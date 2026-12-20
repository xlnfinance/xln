use super::capacity::{OrderbookCapacity, OrderbookDebits, admit_match};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound::{Excluded, Unbounded};

use num_bigint::BigInt;
use xln_rscore_engine::AccountTx;

use crate::types::TargetedAccountTx;
use crate::{DeterministicContext, EntityKernelError, HubProfile, LocalEntityOutput};

use super::book::{
    AddOrder, BOOK_FULL_REJECT, BookEvent, MakerDisposition, add_resting, apply_gtc,
    apply_gtc_with_execution_price, cancel_order, record_accepted_usd_ask_price, resume_crossed,
    set_cached_disposition,
};
use super::math::{
    PRICE_SCALE, base_amount_from_lots, canonical_pair, exact_quote_lot_multiple, lot_scale,
    pair_dimensions, quote_amount_from_weighted_lots, side_for, ten_pow,
};
use super::page::{BookPricePageLocation, page_tree_mut};
use super::resolve::{ResolvePlan, build_resolve_plans};
use super::types::MatcherBookCache;
use super::{
    BookOrder, BookState, OrderbookState, PairDimensions, PairPolicy, SameJOffer, Side,
    canonical_pair_policy,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SameJOutputDelta {
    Upsert {
        account_id: String,
        offer: Box<SameJOffer>,
    },
    Remove {
        account_id: String,
        offer_id: String,
    },
    CancelRequest {
        account_id: String,
        offer_id: String,
    },
    DisputeRemove {
        account_id: String,
        offer_id: String,
    },
}

#[derive(Clone, Debug, Default)]
pub(crate) struct OrderbookEffects {
    pub account_txs: Vec<TargetedAccountTx>,
    pub routed_entity_outputs: Vec<LocalEntityOutput>,
    pub cross_jurisdiction_fills: Vec<crate::cross_j::CrossJurisdictionBookFill>,
    pub matched_swaps: u64,
}

type MakerOverrides = BTreeMap<(String, String), MakerDisposition>;

pub(crate) struct OrderbookPairJob {
    capacity: OrderbookCapacity,
    overrides: MakerOverrides,
    now_ms: u64,
    resumes: Vec<(usize, String)>,
    pair_ids: Vec<String>,
    state: OrderbookState,
    commands: Vec<(usize, String, SameJOffer)>,
    usd_quote_authority: Option<UsdQuoteAuthority>,
    anchored_tokens: Option<BTreeSet<u32>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct UsdQuoteAuthority {
    reference_token_id: u32,
    entity_id: String,
}

struct OfferExecutionContext<'a> {
    deterministic: &'a DeterministicContext,
    overrides: &'a MakerOverrides,
    now_ms: u64,
    usd_quote_authority: Option<&'a UsdQuoteAuthority>,
    anchored_tokens: Option<&'a BTreeSet<u32>>,
}

fn is_authorized_usd_reference_ask(
    authority: Option<&UsdQuoteAuthority>,
    materialized: &MaterializedOffer,
    offer: &SameJOffer,
) -> bool {
    offer.cross_jurisdiction.is_none()
        && authority.is_some_and(|authority| {
            materialized.side == Side::Ask
                && offer.give_token_id != authority.reference_token_id
                && offer.want_token_id == authority.reference_token_id
                && materialized
                    .owner_id
                    .eq_ignore_ascii_case(&authority.entity_id)
        })
}

pub(crate) struct OrderbookPairOutcome {
    pair_ids: Vec<String>,
    state: OrderbookState,
    effects: Vec<(usize, OrderbookEffects)>,
}

pub(crate) type OrderbookPairResult = Result<OrderbookPairOutcome, (usize, EntityKernelError)>;

pub(crate) struct PreparedOrderbookStage {
    effects: OrderbookEffects,
    effect_slots: Vec<Option<OrderbookEffects>>,
    jobs: Vec<OrderbookPairJob>,
    cancelled_pairs: BTreeSet<String>,
}

pub(crate) struct ValidatedOrderbookStage {
    effects: OrderbookEffects,
    outcomes: Vec<OrderbookPairOutcome>,
}

impl PreparedOrderbookStage {
    pub(crate) fn previous_prices(
        &self,
        current_state: &OrderbookState,
    ) -> crate::credit_policy::PreviousPrices {
        let mut map: crate::credit_policy::PreviousPrices = self
            .jobs
            .iter()
            .flat_map(|job| {
                job.pair_ids.iter().map(move |key| {
                    let prices = job
                        .state
                        .books
                        .get(key)
                        .into_iter()
                        .flat_map(|book| &book.orders)
                        .map(|(id, order)| (id.clone(), order.price_ticks.clone()))
                        .collect();
                    (key.clone(), prices)
                })
            })
            .collect();
        for key in &self.cancelled_pairs {
            map.entry(key.clone()).or_insert_with(|| {
                current_state
                    .books
                    .get(key)
                    .into_iter()
                    .flat_map(|book| &book.orders)
                    .map(|(id, order)| (id.clone(), order.price_ticks.clone()))
                    .collect()
            });
        }
        map
    }

    pub(crate) fn take_jobs(&mut self) -> Vec<OrderbookPairJob> {
        std::mem::take(&mut self.jobs)
    }
}

impl OrderbookPairJob {
    pub(crate) fn apply(mut self, context: &DeterministicContext) -> OrderbookPairResult {
        let pair_id = &self.pair_ids[0];
        let mut swept = BTreeSet::new();
        let mut batch = BTreeMap::new();
        let mut effects = Vec::with_capacity(self.commands.len());
        let first_ordinal = self
            .commands
            .first()
            .map(|(ordinal, _, _)| *ordinal)
            .or_else(|| self.resumes.first().map(|(ordinal, _)| *ordinal))
            .unwrap_or(0);
        for book in self.state.books.values_mut() {
            if let Err(error) = init_book_matcher_cache(
                book,
                &self.state.offers,
                &self.state.resolving_offers,
                &self.overrides,
                self.now_ms,
            ) {
                return Err((first_ordinal, error));
            }
        }
        // Cross-J matches are previews until canonical route fill progress is
        // committed. Publishing their working book double-applies the fill
        // and changes counters/roots (R6 S77). Only the resting prefix before
        // the first trade is publishable; later commands keep using the preview.
        let mut published_cross_book = pair_id
            .starts_with("cross:")
            .then(|| (self.state.books.clone(), self.state.pair_by_order.clone()));
        let mut cross_trade_previewed = false;
        let execution = OfferExecutionContext {
            deterministic: context,
            overrides: &self.overrides,
            now_ms: self.now_ms,
            usd_quote_authority: self.usd_quote_authority.as_ref(),
            anchored_tokens: self.anchored_tokens.as_ref(),
        };
        for (ordinal, account_id, offer) in &self.commands {
            let mut command_effects = OrderbookEffects::default();
            if let Err(error) = process_one_offer(
                &mut self.state,
                &mut command_effects,
                account_id,
                offer,
                &execution,
                &mut swept,
                &mut batch,
                &mut self.capacity,
            ) {
                return Err((*ordinal, error));
            }
            if let Some((books, pair_by_order)) = &mut published_cross_book {
                let published_trade_count = books.get(pair_id).map_or(0, |book| book.trade_count);
                cross_trade_previewed |= self
                    .state
                    .books
                    .get(pair_id)
                    .is_some_and(|book| book.trade_count != published_trade_count);
                if !cross_trade_previewed {
                    books.clone_from(&self.state.books);
                    pair_by_order.clone_from(&self.state.pair_by_order);
                }
            }
            effects.push((*ordinal, command_effects));
        }
        for (ordinal, pair_id) in &self.resumes {
            let mut resumed = OrderbookEffects::default();
            if prepare_resume(
                &mut self.state,
                &mut resumed,
                pair_id,
                &execution,
                &mut swept,
            )
            .map_err(|error| (*ordinal, error))?
            {
                drain_crossed(
                    &mut self.state,
                    &mut resumed,
                    pair_id,
                    &execution,
                    &batch,
                    &mut self.capacity,
                )
                .map_err(|error| (*ordinal, error))?;
            }
            effects.push((*ordinal, resumed));
        }
        if let Some((books, pair_by_order)) = published_cross_book {
            self.state.books = books;
            self.state.pair_by_order = pair_by_order;
        }
        // Silent maker removal has no trade event. Reconcile only inactive
        // rows against the final book so a rejected FOK keeps its old index.
        for ((account, offer), disposition) in &self.overrides {
            if *disposition == MakerDisposition::Cancel {
                let id = format!("{account}:{offer}");
                if let Some(pair) = self.state.pair_by_order.get(&id)
                    && !self
                        .state
                        .books
                        .get(pair)
                        .is_some_and(|book| book.orders.contains_key(&id))
                {
                    self.state.pair_by_order.remove(&id);
                }
            }
        }
        flush_all_book_pages(&mut self.state).map_err(|error| (first_ordinal, error))?;
        for book in self.state.books.values_mut() {
            book.matcher_cache = None;
        }
        Ok(OrderbookPairOutcome {
            pair_ids: self.pair_ids,
            state: self.state,
            effects,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct MaterializedOffer {
    account_id: String,
    pair_id: String,
    dimensions: PairDimensions,
    side: Side,
    qty_lots: BigInt,
    owner_id: String,
    order_id: String,
    time_in_force: u8,
}

fn order_id(account_id: &str, offer_id: &str) -> Result<String, EntityKernelError> {
    if account_id.is_empty() || offer_id.is_empty() || offer_id.contains(':') {
        return Err(EntityKernelError::orderbook("SWAP_OFFER_ID_INVALID"));
    }
    Ok(format!("{account_id}:{offer_id}"))
}

fn split_order_id(value: &str) -> Result<(String, String), EntityKernelError> {
    let Some((account, offer)) = value.rsplit_once(':') else {
        return Err(EntityKernelError::orderbook(
            "ORDERBOOK_MALFORMED_BOOK_ORDER",
        ));
    };
    if account.is_empty() || offer.is_empty() {
        return Err(EntityKernelError::orderbook(
            "ORDERBOOK_MALFORMED_BOOK_ORDER",
        ));
    }
    Ok((account.to_string(), offer.to_string()))
}

pub(crate) fn cross_executable_qty_lots(
    market: &crate::cross_j::CrossJurisdictionMarket,
    base_amount: &BigInt,
    quote_amount: &BigInt,
) -> Result<BigInt, EntityKernelError> {
    let base_scale = lot_scale(market.dimensions.base_token_decimals);
    let numerator =
        &base_scale * &market.price_ticks * ten_pow(market.dimensions.quote_token_decimals);
    let denominator = BigInt::from(PRICE_SCALE) * ten_pow(market.dimensions.base_token_decimals);
    let base_lots = base_amount / &base_scale;
    let quote_lots = ((quote_amount + 1u32) * denominator - 1u32) / numerator;
    let bounded = base_lots.min(quote_lots);
    let exact = exact_quote_lot_multiple(market.dimensions, &market.price_ticks)?;
    Ok(&bounded - (&bounded % exact))
}

fn project_cross_remainder(
    account_id: &str,
    offer: &SameJOffer,
    market: &crate::cross_j::CrossJurisdictionMarket,
) -> Result<MaterializedOffer, EntityKernelError> {
    let qty_lots = cross_executable_qty_lots(market, &market.base_amount, &market.quote_amount)?;
    if qty_lots <= BigInt::from(0) {
        return Err(EntityKernelError::SwapRejected {
            code: "cross-dust-remainder",
        });
    }
    Ok(MaterializedOffer {
        account_id: account_id.to_string(),
        pair_id: market.pair_id.clone(),
        dimensions: market.dimensions,
        side: market.side,
        qty_lots,
        owner_id: market.maker_id.clone(),
        order_id: order_id(account_id, &offer.offer_id)?,
        time_in_force: offer.time_in_force.unwrap_or(0),
    })
}

fn materialize(
    account_id: &str,
    offer: &SameJOffer,
    minimum_trade_size: &BigInt,
) -> Result<MaterializedOffer, EntityKernelError> {
    let time_in_force = offer.time_in_force.unwrap_or(0);
    if time_in_force > 2 {
        return Err(EntityKernelError::UnsupportedTimeInForce {
            value: time_in_force,
        });
    }
    if let Some(route) = &offer.cross_jurisdiction {
        let market = crate::cross_j::cross_jurisdiction_market(route)?;
        let materialized = project_cross_remainder(account_id, offer, &market)?;
        let exact = exact_quote_lot_multiple(market.dimensions, &market.price_ticks)?;
        if &materialized.qty_lots % exact != BigInt::from(0) {
            return Err(EntityKernelError::SwapRejected {
                code: "cross-quote-lot-misaligned",
            });
        }
        return Ok(materialized);
    }
    let (_, _, pair_id) = canonical_pair(offer.give_token_id, offer.want_token_id);
    let side = side_for(offer.give_token_id, offer.want_token_id);
    let dimensions = pair_dimensions(side, offer.give_token_decimals, offer.want_token_decimals);
    let (base_amount, quote_amount) = match side {
        Side::Ask => (&offer.give_amount, &offer.want_amount),
        Side::Bid => (&offer.want_amount, &offer.give_amount),
    };
    if base_amount <= &BigInt::from(0) || quote_amount <= &BigInt::from(0) {
        return Err(EntityKernelError::SwapRejected {
            code: "zero-amount",
        });
    }
    if minimum_trade_size > &BigInt::from(0) && quote_amount < minimum_trade_size {
        return Err(EntityKernelError::SwapRejected {
            code: "below-minTradeSize",
        });
    }
    let scale = lot_scale(dimensions.base_token_decimals);
    if base_amount % &scale != BigInt::from(0) {
        return Err(EntityKernelError::SwapRejected {
            code: "lot-misaligned",
        });
    }
    let qty_lots = base_amount / scale;
    let exact = exact_quote_lot_multiple(dimensions, &offer.price_ticks)?;
    if &qty_lots % exact != BigInt::from(0) || qty_lots <= BigInt::from(0) {
        return Err(EntityKernelError::SwapRejected {
            code: "quote-lot-misaligned",
        });
    }
    Ok(MaterializedOffer {
        account_id: account_id.to_string(),
        pair_id,
        dimensions,
        side,
        qty_lots,
        owner_id: if offer.maker_is_left {
            offer.left_entity.clone()
        } else {
            offer.right_entity.clone()
        },
        order_id: order_id(account_id, &offer.offer_id)?,
        time_in_force,
    })
}

fn init_book_matcher_cache(
    book: &mut BookState,
    offers: &BTreeMap<(String, String), SameJOffer>,
    resolving: &BTreeSet<(String, String)>,
    overrides: &MakerOverrides,
    now_ms: u64,
) -> Result<(), EntityKernelError> {
    let mut eligible_bids = BTreeMap::new();
    let mut eligible_asks = BTreeMap::new();
    let mut dispositions = std::collections::HashMap::with_capacity(book.orders.len());
    for order in book.orders.values() {
        let disposition = classify_maker(offers, resolving, overrides, now_ms, order)?;
        dispositions.insert(order.order_id.clone(), disposition);
        if disposition != MakerDisposition::Suspended {
            match order.side {
                Side::Bid => {
                    eligible_bids.insert(
                        (Reverse(order.price_ticks.clone()), order.seq),
                        order.order_id.clone(),
                    );
                }
                Side::Ask => {
                    eligible_asks.insert(
                        (order.price_ticks.clone(), order.seq),
                        order.order_id.clone(),
                    );
                }
            }
        }
    }
    book.matcher_cache = Some(super::types::MatcherBookCache {
        eligible_bids,
        eligible_asks,
        dispositions,
    });
    Ok(())
}

fn mark_order_suspended_in_cache(state: &mut OrderbookState, account_id: &str, offer_id: &str) {
    let Ok(id) = order_id(account_id, offer_id) else {
        return;
    };
    let Some(pair_id) = state.pair_by_order.get(&id) else {
        return;
    };
    let Some(book) = state.books.get_mut(pair_id) else {
        return;
    };
    let (Some(order), Some(cache)) = (book.orders.get(&id), book.matcher_cache.as_mut()) else {
        return;
    };
    cache.dispositions.insert(id, MakerDisposition::Suspended);
    match order.side {
        Side::Bid => {
            cache
                .eligible_bids
                .remove(&(Reverse(order.price_ticks.clone()), order.seq));
        }
        Side::Ask => {
            cache
                .eligible_asks
                .remove(&(order.price_ticks.clone(), order.seq));
        }
    }
}

fn queue_cancel(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    account_id: &str,
    offer_id: &str,
    comment: String,
) -> Result<(), EntityKernelError> {
    let key = (account_id.to_string(), offer_id.to_string());
    let route = state
        .offers
        .get(&key)
        .and_then(|offer| offer.cross_jurisdiction.clone());
    if !state.resolving_offers.insert(key) {
        return Ok(());
    }
    mark_order_suspended_in_cache(state, account_id, offer_id);
    // A cross-j order leaves through its pull: no Account accepts a resolve of it.
    if let Some(route) = route {
        effects.cross_jurisdiction_fills.push(
            crate::cross_j::build_cross_jurisdiction_cancel_fill(offer_id, route)?,
        );
        return Ok(());
    }
    effects.account_txs.push((
        account_id.to_string(),
        AccountTx::SwapResolve {
            offer_id: offer_id.to_string(),
            fill_ratio: 0,
            fill_numerator: None,
            fill_denominator: None,
            cancel_remainder: true,
            comment: Some(comment),
            fee_token_id: None,
            fee_amount: None,
            execution_give_amount: None,
            execution_want_amount: None,
            resting_give_token_id: None,
            resting_want_token_id: None,
            resting_price_ticks: None,
            resting_give_amount: None,
            resting_want_amount: None,
            resting_quantized_give: None,
            resting_quantized_want: None,
        },
    ));
    Ok(())
}

fn index_order_pair(state: &mut OrderbookState, pair_id: &str, order_id: &str) {
    state
        .pair_by_order
        .insert(order_id.to_string(), pair_id.to_string());
}

fn unindex_order_pair(state: &mut OrderbookState, pair_id: &str, order_id: &str) {
    if state.pair_by_order.get(order_id).map(String::as_str) == Some(pair_id) {
        state.pair_by_order.remove(order_id);
    }
}

fn flush_all_book_pages(state: &mut OrderbookState) -> Result<(), EntityKernelError> {
    for book in state.books.values_mut() {
        book.bid_pages.flush()?;
        book.ask_pages.flush()?;
    }
    Ok(())
}

fn apply_pair_index_events(
    state: &mut OrderbookState,
    pair_id: &str,
    taker_order_id: &str,
    events: &[BookEvent],
) {
    for event in events {
        if let BookEvent::CapacityCanceled { order_id } = event {
            unindex_order_pair(state, pair_id, order_id);
        }
        let BookEvent::Trade {
            qty,
            maker_order_id,
            maker_qty_before,
            ..
        } = event
        else {
            continue;
        };
        if qty == maker_qty_before {
            unindex_order_pair(state, pair_id, maker_order_id);
        }
    }
    if state
        .books
        .get(pair_id)
        .is_some_and(|book| book.orders.contains_key(taker_order_id))
    {
        index_order_pair(state, pair_id, taker_order_id);
    } else {
        unindex_order_pair(state, pair_id, taker_order_id);
    }
}

fn require_book<'a>(
    state: &'a OrderbookState,
    pair_id: &str,
) -> Result<&'a BookState, EntityKernelError> {
    state
        .books
        .get(pair_id)
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_INTERNAL_BOOK_MISSING"))
}

fn remove_committed(
    state: &mut OrderbookState,
    account_id: &str,
    offer_id: &str,
) -> Result<Option<String>, EntityKernelError> {
    let Ok(key) = order_id(account_id, offer_id) else {
        return Ok(None);
    };
    let Some(pair_id) = state.pair_by_order.get(&key).cloned() else {
        return Ok(None);
    };
    if let Some(book) = state.books.get_mut(&pair_id)
        && cancel_order(book, &key)?
    {
        unindex_order_pair(state, &pair_id, &key);
        return Ok(Some(pair_id));
    }
    Ok(None)
}

fn is_local_maker(offer: &SameJOffer, entity_id: &str) -> bool {
    let maker = if offer.maker_is_left {
        &offer.left_entity
    } else {
        &offer.right_entity
    };
    maker == entity_id
}

fn apply_final_offer_index(
    state: &mut OrderbookState,
    deltas: &[SameJOutputDelta],
    entity_id: &str,
) {
    for delta in deltas {
        match delta {
            SameJOutputDelta::Upsert { account_id, offer } => {
                if is_local_maker(offer, entity_id) {
                    continue;
                }
                let key = (account_id.clone(), offer.offer_id.clone());
                state.offers.insert(key.clone(), offer.as_ref().clone());
                state.resolving_offers.remove(&key);
            }
            SameJOutputDelta::Remove {
                account_id,
                offer_id,
            } => {
                let key = (account_id.clone(), offer_id.clone());
                state.offers.remove(&key);
                state.resolving_offers.remove(&key);
            }
            SameJOutputDelta::CancelRequest { .. } | SameJOutputDelta::DisputeRemove { .. } => {}
        }
    }
}

fn apply_removes(
    state: &mut OrderbookState,
    deltas: &[SameJOutputDelta],
    resume_pairs: &mut BTreeSet<String>,
) -> Result<BTreeSet<(String, String)>, EntityKernelError> {
    let mut suppressed = BTreeSet::new();
    for delta in deltas {
        match delta {
            SameJOutputDelta::Remove {
                account_id,
                offer_id,
            } => {
                // TS applyCommittedSwapCancelsToOrderbook wakes the touched pair
                // even if the removed row was the ACK's only released offer.
                if let Some(pair) = remove_committed(state, account_id, offer_id)?
                    && !pair.starts_with("cross:")
                {
                    resume_pairs.insert(pair);
                }
            }
            SameJOutputDelta::DisputeRemove {
                account_id,
                offer_id,
            } => {
                remove_committed(state, account_id, offer_id)?;
                suppressed.insert((account_id.clone(), offer_id.clone()));
            }
            SameJOutputDelta::Upsert { .. } | SameJOutputDelta::CancelRequest { .. } => {}
        }
    }
    flush_all_book_pages(state)?;
    Ok(suppressed)
}

fn apply_cancel_requests(
    state: &mut OrderbookState,
    deltas: &[SameJOutputDelta],
    effects: &mut OrderbookEffects,
    cancelled_pairs: &mut BTreeSet<String>,
) -> Result<(), EntityKernelError> {
    for delta in deltas {
        let SameJOutputDelta::CancelRequest {
            account_id,
            offer_id,
        } = delta
        else {
            continue;
        };
        if !state
            .offers
            .contains_key(&(account_id.clone(), offer_id.clone()))
        {
            continue;
        }
        if let Some(pair) = remove_committed(state, account_id, offer_id)? {
            cancelled_pairs.insert(pair);
        }
        queue_cancel(
            state,
            effects,
            account_id,
            offer_id,
            "cancel_request".to_string(),
        )?;
    }
    flush_all_book_pages(state)?;
    Ok(())
}

fn same_snapshot(state: &OrderbookState, account_id: &str, offer: &SameJOffer) -> bool {
    state
        .offers
        .get(&(account_id.to_string(), offer.offer_id.clone()))
        == Some(offer)
}

fn sorted_upserts<'a>(
    deltas: &'a [SameJOutputDelta],
    entity_id: &str,
) -> Result<Vec<(&'a str, &'a SameJOffer)>, EntityKernelError> {
    let mut offers = Vec::new();
    for delta in deltas {
        if let SameJOutputDelta::Upsert { account_id, offer } = delta {
            let include = if let Some(route) = &offer.cross_jurisdiction {
                crate::cross_j::cross_jurisdiction_market(route)?.book_owner == entity_id
            } else {
                !is_local_maker(offer, entity_id)
            };
            if include {
                offers.push((account_id.as_str(), offer.as_ref()));
            }
        }
    }
    offers.sort_by(|left, right| {
        // TS processes admitted cross-j routes before same-J Account offers
        // against the same shared book collection.
        right
            .1
            .cross_jurisdiction
            .is_some()
            .cmp(&left.1.cross_jurisdiction.is_some())
            .then_with(|| {
                left.1
                    .created_height
                    .cmp(&right.1.created_height)
                    .then_with(|| left.0.cmp(right.0))
                    .then_with(|| left.1.offer_id.cmp(&right.1.offer_id))
            })
    });
    Ok(offers)
}

// Committed cross-J rows retain their admission price while signed fill progress
// resizes quantity. Rounding the remainder must not re-run fresh-order admission.
fn materialize_committed(
    account_id: &str,
    offer: &SameJOffer,
) -> Result<MaterializedOffer, EntityKernelError> {
    if let Some(route) = &offer.cross_jurisdiction {
        return project_cross_remainder(
            account_id,
            offer,
            &crate::cross_j::cross_jurisdiction_market(route)?,
        );
    }
    materialize(account_id, offer, &BigInt::from(0))
}

fn classify_maker(
    offers: &BTreeMap<(String, String), SameJOffer>,
    resolving: &BTreeSet<(String, String)>,
    overrides: &MakerOverrides,
    now_ms: u64,
    order: &BookOrder,
) -> Result<MakerDisposition, EntityKernelError> {
    let (account_id, offer_id) = split_order_id(&order.order_id)?;
    let key = (account_id.clone(), offer_id.clone());
    let offer = offers.get(&key).ok_or_else(|| {
        EntityKernelError::orderbook(format!(
            "ORDERBOOK_SAME_SNAPSHOT_MISSING:{}",
            order.order_id
        ))
    })?;
    if let Some(disposition) = overrides.get(&key) {
        return Ok(*disposition);
    }
    if offer
        .cross_jurisdiction
        .as_ref()
        .and_then(|route| route.u64_field("expiresAt"))
        .is_some_and(|expires_at| expires_at > 0 && expires_at <= now_ms)
    {
        return Ok(MakerDisposition::Cancel);
    }
    if resolving.contains(&key) {
        return Ok(MakerDisposition::Suspended);
    }
    let canonical = materialize_committed(&account_id, offer)?;
    if canonical.side != order.side
        || (offer.cross_jurisdiction.is_none() && offer.price_ticks != order.price_ticks)
        || canonical.owner_id != order.owner_id
        || canonical.qty_lots != order.qty_lots
    {
        return Err(EntityKernelError::orderbook(format!(
            "ORDERBOOK_CACHE_MISMATCH:{}",
            order.order_id
        )));
    }
    Ok(MakerDisposition::Eligible)
}

pub(super) fn validate_restored_state(state: &OrderbookState) -> Result<(), EntityKernelError> {
    for (pair_id, book) in &state.books {
        let expected_dimensions = state.pair_dimensions.get(pair_id);
        if expected_dimensions.is_none() && !pair_id.starts_with("cross:") {
            return Err(EntityKernelError::orderbook(
                "ORDERBOOK_PAIR_DIMENSIONS_MISSING",
            ));
        }
        for order in book.orders.values() {
            // Static restore has no wall clock; passing `now_ms = 0` skips expiry
            // (`expires_at > 0 && expires_at <= 0` is always false) while still
            // validating snapshot existence and canonical order dimensions.
            classify_maker(
                &state.offers,
                &state.resolving_offers,
                &MakerOverrides::new(),
                0,
                order,
            )?;
            let (account_id, offer_id) = split_order_id(&order.order_id)?;
            let offer = state
                .offers
                .get(&(account_id.clone(), offer_id))
                .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_SAME_SNAPSHOT_MISSING"))?;
            let materialized = materialize_committed(&account_id, offer)?;
            // Cross-J dimensions belong to each authenticated route, not the
            // same-J pairDimensions map. Materialization still verifies every
            // restored order against its canonical route and venue.
            if materialized.pair_id != *pair_id
                || expected_dimensions.is_some_and(|value| value != &materialized.dimensions)
            {
                return Err(EntityKernelError::orderbook(
                    "ORDERBOOK_RESTORED_PAIR_MISMATCH",
                ));
            }
        }
    }
    Ok(())
}

fn band_bounds(anchor: &BigInt) -> (BigInt, BigInt) {
    let raw_offset = anchor * BigInt::from(3_000_u32) / BigInt::from(10_000_u32);
    let offset = if raw_offset == BigInt::from(0) {
        BigInt::from(1)
    } else {
        raw_offset
    };
    let min_allowed = if *anchor > offset {
        anchor - &offset
    } else {
        BigInt::from(1)
    };
    (min_allowed, anchor + offset)
}

fn band_anchor(
    book: &BookState,
    state: &OrderbookState,
    overrides: &MakerOverrides,
    now_ms: u64,
    policy: &PairPolicy,
    has_explicit_policy: bool,
) -> Result<Option<BigInt>, EntityKernelError> {
    let (best_bid, best_ask) = super::book::best_eligible_top(book, &mut |order| {
        classify_maker(
            &state.offers,
            &state.resolving_offers,
            overrides,
            now_ms,
            order,
        )
    })?;
    Ok(
        match (
            best_bid.map(|o| o.price_ticks),
            best_ask.map(|o| o.price_ticks),
        ) {
            (Some(bid), Some(ask)) => Some((bid + ask) / BigInt::from(2)),
            (_, _) if has_explicit_policy => Some(policy.mid_price_ticks.clone()),
            (Some(bid), None) => Some(bid),
            (None, Some(ask)) => Some(ask),
            (None, None) => None,
        },
    )
}

/// Stable price re-order of one index range. Equal prices keep their index
/// order, which is seq ascending (FIFO) on both sides.
fn by_price<'a, P: Ord + 'a>(
    range: impl Iterator<Item = (P, &'a String)>,
    descending: bool,
) -> Vec<String> {
    let mut rows = range.collect::<Vec<_>>();
    rows.sort_by(|left, right| {
        let order = left.0.cmp(&right.0);
        if descending { order.reverse() } else { order }
    });
    rows.into_iter()
        .map(|(_, order_id)| order_id.clone())
        .collect()
}

/// Exact TS `bookOrdersOutsidePriceRange` order. Each sweep cancel folds into
/// the order-dependent event hash and queues a resolve, so this order is
/// consensus: bids then asks; per side, prices below `min` ascending, then
/// prices above `max` descending; FIFO within one price.
fn out_of_band_order_ids(book: &BookState, min: &BigInt, max: &BigInt) -> Vec<String> {
    let mut ids = by_price(
        book.bids
            .range((Excluded((Reverse(min.clone()), u64::MAX)), Unbounded))
            .map(|((Reverse(price), _), order_id)| (price, order_id)),
        false,
    );
    ids.extend(
        book.bids
            .range(..(Reverse(max.clone()), 0))
            .map(|(_, order_id)| order_id.clone()),
    );
    ids.extend(
        book.asks
            .range(..(min.clone(), 0))
            .map(|(_, order_id)| order_id.clone()),
    );
    ids.extend(by_price(
        book.asks
            .range((Excluded((max.clone(), u64::MAX)), Unbounded))
            .map(|((price, _), order_id)| (price, order_id)),
        true,
    ));
    ids
}

fn sweep_pair(
    state: &mut OrderbookState,
    pair_id: &str,
    policy: &PairPolicy,
    has_explicit_policy: bool,
    overrides: &MakerOverrides,
    now_ms: u64,
    effects: &mut OrderbookEffects,
) -> Result<(), EntityKernelError> {
    let Some(book) = state.books.get(pair_id) else {
        return Ok(());
    };
    let Some(anchor) = band_anchor(book, state, overrides, now_ms, policy, has_explicit_policy)?
    else {
        return Ok(());
    };
    let (min, max) = band_bounds(&anchor);
    // `orders.values().filter(...)` was O(all open orders) once per pair per
    // Entity frame. The price indices already contain the exact two disjoint
    // ranges, so a no-op sweep is now O(log n), and work is O(outliers).
    let candidates = out_of_band_order_ids(book, &min, &max)
        .into_iter()
        .map(|order_id| {
            book.orders
                .get(&order_id)
                .cloned()
                .ok_or_else(|| EntityKernelError::orderbook("BOOK_ORDER_INDEX_MISSING"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    for order in candidates {
        let disposition = if let Some(cached) = state
            .books
            .get(pair_id)
            .and_then(|book| book.matcher_cache.as_ref())
            .and_then(|cache| cache.dispositions.get(&order.order_id))
            .copied()
        {
            cached
        } else {
            classify_maker(
                &state.offers,
                &state.resolving_offers,
                overrides,
                now_ms,
                &order,
            )?
        };
        if disposition == MakerDisposition::Suspended {
            continue;
        }
        let (account_id, offer_id) = split_order_id(&order.order_id)?;
        if let Some(book) = state.books.get_mut(pair_id)
            && cancel_order(book, &order.order_id)?
        {
            unindex_order_pair(state, pair_id, &order.order_id);
        }
        if disposition == MakerDisposition::Cancel {
            continue;
        }
        queue_cancel(
            state,
            effects,
            &account_id,
            &offer_id,
            format!("outside-anchor-band:{}", order.price_ticks),
        )?;
    }
    Ok(())
}

fn queue_plans(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    plans: Vec<ResolvePlan>,
) -> Result<(), EntityKernelError> {
    for plan in plans {
        let offer_id = plan.offer_id.clone();
        let key = (plan.account_id.clone(), plan.offer_id);
        if !state.resolving_offers.insert(key) {
            return Err(EntityKernelError::orderbook(
                "ORDERBOOK_TRADE_PARTICIPANT_ALREADY_RESOLVING",
            ));
        }
        mark_order_suspended_in_cache(state, &plan.account_id, &offer_id);
        effects.account_txs.push((plan.account_id, plan.tx));
    }
    Ok(())
}

fn process_cross_jurisdiction_events(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    events: &[BookEvent],
    taker_order_id: &str,
    cancel_taker_remainder: bool,
) -> Result<(), EntityKernelError> {
    // Positional output: fills leave in trade order, maker before taker, never by order id.
    let mut aggregates = Vec::<(&String, BigInt, BigInt)>::new();
    let mut positions = BTreeMap::new();
    for event in events {
        let BookEvent::Trade {
            price,
            qty,
            maker_order_id,
            taker_order_id,
            ..
        } = event
        else {
            continue;
        };
        for order_id in [maker_order_id, taker_order_id] {
            let position = *positions.entry(order_id).or_insert_with(|| {
                aggregates.push((order_id, BigInt::from(0), BigInt::from(0)));
                aggregates.len() - 1
            });
            aggregates[position].1 += qty;
            aggregates[position].2 += price * qty;
        }
    }
    let mut net_by_asset: BTreeMap<String, BigInt> = BTreeMap::new();
    for (order_id, filled_lots, weighted_cost) in aggregates {
        let (account_id, offer_id) = split_order_id(order_id)?;
        let key = (account_id.clone(), offer_id.clone());
        let offer = state
            .offers
            .get(&key)
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_CROSS_J_FILL_META_MISSING"))?;
        let route = offer
            .cross_jurisdiction
            .as_ref()
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_CROSS_J_FILL_META_MISSING"))?;
        let market = crate::cross_j::cross_jurisdiction_market(route)?;
        let execution_base =
            base_amount_from_lots(market.dimensions.base_token_decimals, &filled_lots);
        let execution_quote = quote_amount_from_weighted_lots(market.dimensions, &weighted_cost);
        let (execution_source, execution_target) = if market.side == Side::Ask {
            (execution_base, execution_quote)
        } else {
            (execution_quote, execution_base)
        };
        let fill = crate::cross_j::build_cross_jurisdiction_book_fill(
            &offer_id,
            route.clone(),
            &market,
            &execution_source,
            &execution_target,
            order_id == taker_order_id && cancel_taker_remainder,
        )?;
        *net_by_asset
            .entry(market.source_asset_key)
            .or_insert_with(|| BigInt::from(0)) -= execution_source;
        *net_by_asset
            .entry(market.target_asset_key)
            .or_insert_with(|| BigInt::from(0)) += execution_target;
        effects.cross_jurisdiction_fills.push(fill);
        state.resolving_offers.insert(key);
        mark_order_suspended_in_cache(state, &account_id, &offer_id);
    }
    let mismatches = net_by_asset
        .into_iter()
        .filter(|(_, value)| value != &BigInt::from(0))
        .map(|(asset, value)| format!("{asset}={value}"))
        .collect::<Vec<_>>();
    if !mismatches.is_empty() {
        return Err(EntityKernelError::orderbook(format!(
            "CROSS_J_TRADE_CONSERVATION_FAILED:{}",
            mismatches.join(",")
        )));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn process_events(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    materialized: &MaterializedOffer,
    current_order_id: &str,
    current_offer: &SameJOffer,
    events: &[BookEvent],
    batch: &BTreeMap<String, &SameJOffer>,
    taker_fee_bps: u16,
) -> Result<(), EntityKernelError> {
    for event in events {
        if let BookEvent::CapacityCanceled { order_id } = event {
            let (account, offer) = split_order_id(order_id)?;
            queue_cancel(
                state,
                effects,
                &account,
                &offer,
                "counterparty-capacity".into(),
            )?;
        }
    }
    let trades = events
        .iter()
        .filter(|event| matches!(event, BookEvent::Trade { .. }))
        .count();
    let rejects: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            BookEvent::Reject {
                reason,
                blocking_order_id,
            } => Some((*reason, blocking_order_id.clone())),
            _ => None,
        })
        .collect();
    if !rejects.is_empty()
        && let Some(route) = &current_offer.cross_jurisdiction
    {
        // TS `processCrossOrderbookOffer`: an expected lifecycle reject cancels
        // the order through the route/ladder lifecycle; anything else is a
        // projection fault (TS ORDERBOOK_LIVE_PROJECTION_REJECT).
        let reasons = rejects
            .iter()
            .map(|value| value.0)
            .collect::<Vec<_>>()
            .join(",");
        // A full venue joins them: TS cancels the cross offer exactly like an
        // expected lifecycle reject (`queueRejectedCrossOfferCancellation`).
        if !rejects.iter().all(|(reason, _)| {
            matches!(
                *reason,
                "no fill"
                    | "FOK cannot fill entirely"
                    | "STP cancel taker"
                    | BOOK_FULL_REJECT
                    | "BOOK_PAGE_SEQUENCE_EXHAUSTED"
            )
        }) {
            return Err(EntityKernelError::orderbook(format!(
                "ORDERBOOK_LIVE_PROJECTION_REJECT:{}:{reasons}",
                current_offer.offer_id
            )));
        }
        if trades > 0 {
            // A self-trade after a fill ends the taker: its remainder leaves with the fill.
            return process_cross_jurisdiction_events(
                state,
                effects,
                events,
                current_order_id,
                true,
            );
        }
        let key = (
            materialized.account_id.clone(),
            current_offer.offer_id.clone(),
        );
        state.resolving_offers.insert(key);
        effects.cross_jurisdiction_fills.push(
            crate::cross_j::build_cross_jurisdiction_cancel_fill(
                &current_offer.offer_id,
                route.clone(),
            )?,
        );
        return Ok(());
    }
    if !rejects.is_empty() && trades == 0 {
        let comment = if rejects
            .iter()
            .any(|(reason, _)| *reason == BOOK_FULL_REJECT)
        {
            // TS `rejectFullBook` comment: `book-full:<maxOrders>`.
            let max_orders = require_book(state, &materialized.pair_id)?.max_orders;
            format!("{BOOK_FULL_REJECT}:{max_orders}")
        } else if rejects
            .iter()
            .any(|(reason, _)| *reason == "counterparty-capacity")
        {
            "counterparty-capacity".into()
        } else {
            rejects
                .iter()
                .find_map(|(reason, blocking)| {
                    (*reason == "STP cancel taker")
                        .then(|| format!("STP:{}", blocking.clone().unwrap_or_default()))
                })
                .unwrap_or_else(|| {
                    // TS signs this prefix even for IOC/FOK no-fill outcomes.
                    // A bare reason produces a different bilateral frame hash.
                    format!(
                        "post-only-reject:{}",
                        rejects
                            .iter()
                            .map(|value| value.0)
                            .collect::<Vec<_>>()
                            .join(", ")
                    )
                })
        };
        queue_cancel(
            state,
            effects,
            &materialized.account_id,
            &current_offer.offer_id,
            comment,
        )?;
        return Ok(());
    }
    if current_offer.cross_jurisdiction.is_some() {
        // SwapMatched counts committed book tradeCount changes. Cross-J
        // previews create route fill work, not committed book trades.
        return process_cross_jurisdiction_events(
            state,
            effects,
            events,
            current_order_id,
            materialized.time_in_force != 0,
        );
    }
    let book = state
        .books
        .get(&materialized.pair_id)
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_PAIR_MISSING"))?;
    let plans = build_resolve_plans(
        events,
        current_order_id,
        current_offer,
        &state.offers,
        batch,
        book,
        materialized.dimensions,
        taker_fee_bps,
    )?;
    let trades = u64::try_from(trades)
        .map_err(|_| EntityKernelError::orderbook("ORDERBOOK_MATCH_COUNT_ENCODING"))?;
    effects.matched_swaps = effects
        .matched_swaps
        .checked_add(trades)
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_MATCH_COUNT_OVERFLOW"))?;
    queue_plans(state, effects, plans)
}

fn identical_order(
    book: &BookState,
    materialized: &MaterializedOffer,
    offer: &SameJOffer,
) -> Result<bool, EntityKernelError> {
    let Some(existing) = book.orders.get(&materialized.order_id) else {
        return Ok(false);
    };
    if existing.owner_id != materialized.owner_id
        || existing.side != materialized.side
        || existing.qty_lots != materialized.qty_lots
        || existing.price_ticks != offer.price_ticks
    {
        return Err(EntityKernelError::orderbook("ORDERBOOK_CACHE_MISMATCH"));
    }
    Ok(true)
}

fn process_resumed_events(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    pair_id: &str,
    taker_order_id: &str,
    events: &[BookEvent],
    batch: &BTreeMap<String, &SameJOffer>,
    execution: &OfferExecutionContext<'_>,
) -> Result<(), EntityKernelError> {
    let context = execution.deterministic;
    apply_pair_index_events(state, pair_id, taker_order_id, events);
    let (taker_account, taker_offer_id) = split_order_id(taker_order_id)?;
    let taker_offer = state
        .offers
        .get(&(taker_account.clone(), taker_offer_id.clone()))
        .cloned()
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_SAME_SNAPSHOT_MISSING"))?;
    // An admitted row passed the size gate once; a partial fill may leave less.
    let taker_materialized = materialize(&taker_account, &taker_offer, &BigInt::from(0_u8))?;
    process_events(
        state,
        effects,
        &taker_materialized,
        taker_order_id,
        &taker_offer,
        events,
        batch,
        context.swap_taker_fee_bps,
    )?;
    if state
        .books
        .get(pair_id)
        .is_some_and(|book| book.orders.contains_key(taker_order_id))
    {
        let key = (taker_account, taker_offer_id);
        let disposition = execution.overrides.get(&key).copied().unwrap_or_else(|| {
            if state.resolving_offers.contains(&key) {
                MakerDisposition::Suspended
            } else {
                MakerDisposition::Eligible
            }
        });
        if let Some(book) = state.books.get_mut(pair_id) {
            set_cached_disposition(book, taker_order_id, disposition);
        }
    }
    Ok(())
}

fn drain_crossed(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    pair_id: &str,
    execution: &OfferExecutionContext<'_>,
    batch: &BTreeMap<String, &SameJOffer>,
    capacity: &mut OrderbookCapacity,
) -> Result<(), EntityKernelError> {
    let dimensions = *state
        .pair_dimensions
        .get(pair_id)
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_PAIR_DIMENSIONS_MISSING"))?;
    let limit = require_book(state, pair_id)?.orders.len();
    for resumed_count in 0.. {
        let book = state
            .books
            .get_mut(pair_id)
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_PAIR_MISSING"))?;
        let mut reserved = OrderbookCapacity::new();
        let mut admit =
            |maker: &BookOrder, taker: &AddOrder, price: &BigInt, qty: &BigInt, reserve: bool| {
                admit_match(
                    &state.offers,
                    capacity,
                    &mut reserved,
                    maker,
                    taker,
                    price,
                    qty,
                    reserve,
                )
            };
        let resumed = resume_crossed(
            book,
            dimensions,
            |maker| {
                classify_maker(
                    &state.offers,
                    &state.resolving_offers,
                    execution.overrides,
                    execution.now_ms,
                    maker,
                )
            },
            Some(&mut admit),
        )?;
        let Some((taker_order_id, events)) = resumed else {
            return Ok(());
        };
        if resumed_count >= limit {
            return Err(EntityKernelError::orderbook(
                "ORDERBOOK_SAME_DRAIN_NON_TERMINATING",
            ));
        }
        process_resumed_events(
            state,
            effects,
            pair_id,
            &taker_order_id,
            &events,
            batch,
            execution,
        )?;
        for (key, amount) in reserved {
            *capacity.get_mut(&key).expect("admitted capacity") -= amount;
        }
    }
    unreachable!();
}

// TS resumeCrossedSameOrderbookPair: the oldest eligible resting order seeds the
// drain. It passed the entry gates once, so only the once-per-pass sweep runs.
fn prepare_resume(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    pair_id: &str,
    execution: &OfferExecutionContext<'_>,
    swept: &mut BTreeSet<String>,
) -> Result<bool, EntityKernelError> {
    let mut rows = require_book(state, pair_id)?
        .orders
        .values()
        .map(|order| (order.seq, order.order_id.clone()))
        .collect::<Vec<_>>();
    rows.sort_unstable_by_key(|(seq, _)| *seq);
    for (_, id) in rows {
        let book = require_book(state, pair_id)?;
        let order = &book.orders[&id];
        let disposition = match book
            .matcher_cache
            .as_ref()
            .and_then(|cache| cache.dispositions.get(&id).copied())
        {
            Some(disposition) => disposition,
            None => classify_maker(
                &state.offers,
                &state.resolving_offers,
                execution.overrides,
                execution.now_ms,
                order,
            )?,
        };
        if disposition != MakerDisposition::Eligible {
            continue;
        }
        let key = split_order_id(&id)?;
        let offer = state
            .offers
            .get(&key)
            .cloned()
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_SAME_SNAPSHOT_MISSING"))?;
        if offer.cross_jurisdiction.is_some() {
            return Err(EntityKernelError::orderbook("ORDERBOOK_CACHE_MISMATCH"));
        }
        let resting = materialize(&key.0, &offer, &BigInt::from(0_u8))?;
        if resting.pair_id != pair_id || !identical_order(book, &resting, &offer)? {
            return Err(EntityKernelError::orderbook("ORDERBOOK_CACHE_MISMATCH"));
        }
        sweep_pair_once(state, effects, &offer, &resting, execution, swept)?;
        return Ok(true);
    }
    Ok(false)
}

/// The pair policy of a same-J offer, after the pair's one sweep in this pass.
fn sweep_pair_once(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    offer: &SameJOffer,
    materialized: &MaterializedOffer,
    execution: &OfferExecutionContext<'_>,
    swept: &mut BTreeSet<String>,
) -> Result<(PairPolicy, bool), EntityKernelError> {
    let (base, quote, _) = canonical_pair(offer.give_token_id, offer.want_token_id);
    let (policy, catalog_explicit) = canonical_pair_policy(base, quote, materialized.dimensions);
    let explicit = catalog_explicit
        && execution
            .anchored_tokens
            .is_none_or(|ids| ids.contains(&base) && ids.contains(&quote));
    // Cross venues follow TS cross admission, which does not apply the same-J
    // anchor band. Its cancellation is a cross fill/close lifecycle, never a
    // unilateral SwapResolve on a signed Pull-bearing Account offer.
    if offer.cross_jurisdiction.is_none() && swept.insert(materialized.pair_id.clone()) {
        sweep_pair(
            state,
            &materialized.pair_id,
            &policy,
            explicit,
            execution.overrides,
            execution.now_ms,
            effects,
        )?;
    }
    Ok((policy, explicit))
}

fn prepare_offer(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    account_id: &str,
    offer: &SameJOffer,
    execution: &OfferExecutionContext<'_>,
    swept: &mut BTreeSet<String>,
) -> Result<Option<(MaterializedOffer, PairPolicy)>, EntityKernelError> {
    if state
        .resolving_offers
        .contains(&(account_id.to_string(), offer.offer_id.clone()))
    {
        return Ok(None);
    }
    // A signed offer cannot redefine the registry layout of a shared same-J pair.
    if offer.cross_jurisdiction.is_none()
        && (super::canonical_token_decimals(offer.give_token_id) != Some(offer.give_token_decimals)
            || super::canonical_token_decimals(offer.want_token_id)
                != Some(offer.want_token_decimals))
    {
        queue_cancel(
            state,
            effects,
            account_id,
            &offer.offer_id,
            "token-decimals-mismatch".into(),
        )?;
        return Ok(None);
    }
    let context = execution.deterministic;
    let materialized = match materialize(account_id, offer, &context.minimum_trade_size) {
        Ok(value) => value,
        Err(EntityKernelError::SwapRejected { code }) => {
            queue_cancel(
                state,
                effects,
                account_id,
                &offer.offer_id,
                code.to_string(),
            )?;
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    if let Some(existing) = state.pair_dimensions.get(&materialized.pair_id)
        && existing != &materialized.dimensions
    {
        queue_cancel(
            state,
            effects,
            account_id,
            &offer.offer_id,
            "pair-decimals-mismatch".to_string(),
        )?;
        return Ok(None);
    }
    let (policy, has_explicit_policy) =
        sweep_pair_once(state, effects, offer, &materialized, execution, swept)?;
    if let Some(supplied) = context.pair_policies.get(&materialized.pair_id)
        && supplied != &policy
    {
        return Err(EntityKernelError::orderbook(format!(
            "ORDERBOOK_PAIR_POLICY_DRIFT:{}",
            materialized.pair_id
        )));
    }
    let anchor = if offer.cross_jurisdiction.is_some() {
        None
    } else {
        match state.books.get(&materialized.pair_id) {
            Some(book) => band_anchor(
                book,
                state,
                execution.overrides,
                execution.now_ms,
                &policy,
                has_explicit_policy,
            )?,
            None => has_explicit_policy.then(|| policy.mid_price_ticks.clone()),
        }
    };
    if let Some(anchor) = anchor {
        let (min, max) = band_bounds(&anchor);
        if offer.price_ticks < min || offer.price_ticks > max {
            queue_cancel(
                state,
                effects,
                account_id,
                &offer.offer_id,
                format!("outside-anchor-band:{}", offer.price_ticks),
            )?;
            return Ok(None);
        }
    }
    Ok(Some((materialized, policy)))
}

/// TS cross admission reads the grid by (give, want), not by (base, quote): a
/// cross book that a bid opens gets the default width.
fn new_book_width(offer: &SameJOffer, dimensions: PairDimensions, policy: &PairPolicy) -> u32 {
    if offer.cross_jurisdiction.is_none() {
        return policy.book_bucket_width_ticks;
    }
    let (policy, _) = canonical_pair_policy(offer.give_token_id, offer.want_token_id, dimensions);
    policy.book_bucket_width_ticks
}

#[allow(clippy::too_many_arguments)]
fn process_one_offer<'a>(
    state: &mut OrderbookState,
    effects: &mut OrderbookEffects,
    account_id: &str,
    offer: &'a SameJOffer,
    execution: &OfferExecutionContext<'_>,
    swept: &mut BTreeSet<String>,
    batch: &mut BTreeMap<String, &'a SameJOffer>,
    capacity: &mut OrderbookCapacity,
) -> Result<(), EntityKernelError> {
    let Some((materialized, policy)) =
        prepare_offer(state, effects, account_id, offer, execution, swept)?
    else {
        return Ok(());
    };
    let pair_already_exists = state.books.contains_key(&materialized.pair_id);
    // TS creates the empty candidate book before price-band validation but
    // publishes it only after the command is accepted. Persisting it earlier
    // makes a rejected first offer mutate pairDimensions/books and forks the
    // Entity root even though both engines emit the same cancel transaction.
    if !pair_already_exists {
        let mut book = BookState::empty(
            state.max_orders_per_pair,
            new_book_width(offer, materialized.dimensions, &policy),
        );
        book.matcher_cache = Some(MatcherBookCache::default());
        state.books.insert(materialized.pair_id.clone(), book);
    }
    batch.insert(materialized.order_id.clone(), offer);
    let is_identical = identical_order(
        require_book(state, &materialized.pair_id)?,
        &materialized,
        offer,
    )?;
    if is_identical && offer.cross_jurisdiction.is_none() {
        return drain_crossed(
            state,
            effects,
            &materialized.pair_id,
            execution,
            batch,
            capacity,
        );
    }
    let offers = &state.offers;
    let resolving = &state.resolving_offers;
    let book = state
        .books
        .get_mut(&materialized.pair_id)
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_INTERNAL_BOOK_MISSING"))?;
    let is_cross_jurisdiction = offer.cross_jurisdiction.is_some();
    let mut reserved = OrderbookCapacity::new();
    let mut admit =
        |maker: &BookOrder, taker: &AddOrder, price: &BigInt, qty: &BigInt, reserve: bool| {
            admit_match(
                offers,
                capacity,
                &mut reserved,
                maker,
                taker,
                price,
                qty,
                reserve,
            )
        };
    let events_and_taker = if is_identical && is_cross_jurisdiction {
        None
    } else {
        let input = AddOrder {
            order_id: materialized.order_id.clone(),
            owner_id: materialized.owner_id.clone(),
            side: materialized.side,
            price_ticks: offer.price_ticks.clone(),
            qty_lots: materialized.qty_lots.clone(),
            time_in_force: materialized.time_in_force,
        };
        let events = if is_cross_jurisdiction {
            apply_gtc_with_execution_price(
                book,
                input,
                materialized.dimensions,
                |maker| {
                    classify_maker(
                        offers,
                        resolving,
                        execution.overrides,
                        execution.now_ms,
                        maker,
                    )
                },
                |maker, taker| {
                    // Source savings: execution is always at the ask, never
                    // generic maker price when a bid rests first.
                    if taker.side == Side::Ask {
                        taker.price_ticks.clone()
                    } else {
                        maker.price_ticks.clone()
                    }
                },
                None,
            )?
        } else {
            apply_gtc(
                book,
                input,
                materialized.dimensions,
                |maker| {
                    classify_maker(
                        offers,
                        resolving,
                        execution.overrides,
                        execution.now_ms,
                        maker,
                    )
                },
                Some(&mut admit),
            )?
        };
        Some((materialized.order_id.clone(), events))
    };
    let accepted = events_and_taker.as_ref().is_none_or(|(_, events)| {
        let has_trade = events
            .iter()
            .any(|event| matches!(event, BookEvent::Trade { .. }));
        let has_reject = events
            .iter()
            .any(|event| matches!(event, BookEvent::Reject { .. }));
        has_trade || !has_reject
    });
    if accepted && offer.cross_jurisdiction.is_none() {
        state
            .pair_dimensions
            .insert(materialized.pair_id.clone(), materialized.dimensions);
    }
    if accepted
        && is_authorized_usd_reference_ask(execution.usd_quote_authority, &materialized, offer)
    {
        let book = state
            .books
            .get_mut(&materialized.pair_id)
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_PAIR_MISSING"))?;
        // This authority-only price is consensus state: update it after the
        // accepted command's normal book event, exactly like TypeScript.
        record_accepted_usd_ask_price(book, &offer.price_ticks)?;
    }
    if let Some((taker_order_id, events)) = events_and_taker {
        process_resumed_events(
            state,
            effects,
            &materialized.pair_id,
            &taker_order_id,
            &events,
            batch,
            execution,
        )?;
    }
    if accepted {
        for (key, amount) in reserved {
            *capacity.get_mut(&key).expect("admitted capacity") -= amount;
        }
    }
    if !accepted && !pair_already_exists {
        state.books.remove(&materialized.pair_id);
    }
    Ok(())
}

/// Pairs sharing an Account/token are not independent: preserve accepted input
/// positions inside one worker job so the committed budget is consumed once.
fn group_capacity_jobs(jobs: Vec<OrderbookPairJob>) -> Vec<OrderbookPairJob> {
    let mut groups: Vec<OrderbookPairJob> = Vec::new();
    for mut job in jobs {
        let mut index = 0;
        while index < groups.len() {
            if !groups[index]
                .capacity
                .keys()
                .any(|key| job.capacity.contains_key(key))
            {
                index += 1;
                continue;
            }
            let group = groups.remove(index);
            job.pair_ids.extend(group.pair_ids);
            job.commands.extend(group.commands);
            job.capacity.extend(group.capacity);
            job.overrides.extend(group.overrides);
            job.resumes.extend(group.resumes);
            job.state.books.extend(group.state.books);
            job.state.offers.extend(group.state.offers);
            job.state
                .resolving_offers
                .extend(group.state.resolving_offers);
            job.state.pair_by_order.extend(group.state.pair_by_order);
            job.state
                .pair_dimensions
                .extend(group.state.pair_dimensions);
            index = 0;
        }
        job.commands.sort_by_key(|(ordinal, _, _)| *ordinal);
        job.resumes.sort_by_key(|(ordinal, _)| *ordinal);
        groups.push(job);
    }
    groups
}

/// Collect ACK wakes for surviving crossed orders. Removals schedule their own pairs.
fn released_crossed_pairs(
    state: &OrderbookState,
    debits: &super::OrderbookDebits,
) -> Result<BTreeSet<String>, EntityKernelError> {
    let mut pairs = BTreeSet::new();
    for key in &debits.released {
        let Some(offer) = state.offers.get(key) else {
            continue;
        };
        if state.resolving_offers.contains(key)
            || debits.inactive.contains(&key.0)
            || offer.cross_jurisdiction.is_some()
            || debits
                .pending
                .contains(&(key.0.clone(), offer.want_token_id))
        {
            continue;
        }
        let id = order_id(&key.0, &key.1)?;
        let Some(pair) = state.pair_by_order.get(&id) else {
            continue;
        };
        let book = require_book(state, pair)?;
        let order = book
            .orders
            .get(&id)
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_CACHE_MISMATCH"))?;
        let crossed = match order.side {
            Side::Ask => book
                .best_bid()
                .is_some_and(|price| price >= &order.price_ticks),
            Side::Bid => book
                .best_ask()
                .is_some_and(|price| price <= &order.price_ticks),
        };
        if crossed {
            pairs.insert(pair.clone());
        }
    }
    Ok(pairs)
}

pub(crate) fn collect_orderbook_capacity_targets(
    state: Option<&OrderbookState>,
    deltas: &[SameJOutputDelta],
    debits: &OrderbookDebits,
) -> Result<BTreeMap<String, BTreeSet<u32>>, EntityKernelError> {
    let mut requested = BTreeMap::<String, BTreeSet<u32>>::new();
    if deltas.is_empty() && debits.released.is_empty() {
        return Ok(requested);
    }
    let mut touched_pairs = BTreeSet::new();
    for delta in deltas {
        match delta {
            SameJOutputDelta::Upsert { account_id, offer } => {
                if offer.cross_jurisdiction.is_none() {
                    requested
                        .entry(account_id.clone())
                        .or_default()
                        .insert(offer.want_token_id);
                    let (_, _, pair_id) = canonical_pair(offer.give_token_id, offer.want_token_id);
                    touched_pairs.insert(pair_id);
                }
            }
            SameJOutputDelta::Remove {
                account_id,
                offer_id,
            } => {
                if let Some(book_state) = state
                    && let Ok(id) = order_id(account_id, offer_id)
                    && let Some(pair_id) = book_state.pair_by_order.get(&id)
                    && !pair_id.starts_with("cross:")
                {
                    touched_pairs.insert(pair_id.clone());
                }
            }
            SameJOutputDelta::CancelRequest { .. } | SameJOutputDelta::DisputeRemove { .. } => {}
        }
    }
    if let Some(book_state) = state {
        for key in &debits.released {
            if let Some(offer) = book_state.offers.get(key)
                && offer.cross_jurisdiction.is_none()
            {
                requested
                    .entry(key.0.clone())
                    .or_default()
                    .insert(offer.want_token_id);
                if let Ok(id) = order_id(&key.0, &key.1)
                    && let Some(pair_id) = book_state.pair_by_order.get(&id)
                    && !pair_id.starts_with("cross:")
                {
                    touched_pairs.insert(pair_id.clone());
                }
            }
        }
        for pair_id in touched_pairs {
            if let Some(book) = book_state.books.get(&pair_id) {
                for id in book.orders.keys() {
                    let key = split_order_id(id)?;
                    if let Some(offer) = book_state.offers.get(&key)
                        && offer.cross_jurisdiction.is_none()
                    {
                        requested
                            .entry(key.0)
                            .or_default()
                            .insert(offer.want_token_id);
                    }
                }
            }
        }
    }
    Ok(requested)
}

#[expect(
    clippy::too_many_arguments,
    reason = "orderbook stage preparation keeps all inputs explicit"
)]
pub(crate) fn prepare_orderbook_outputs(
    state: &mut OrderbookState,
    deltas: &[SameJOutputDelta],
    context: &DeterministicContext,
    entity_id: &str,
    hub_profile: Option<&HubProfile>,
    anchored_tokens: Option<&BTreeSet<u32>>,
    capacity: &OrderbookCapacity,
    debits: &super::OrderbookDebits,
    now_ms: u64,
) -> Result<PreparedOrderbookStage, EntityKernelError> {
    let mut effects = OrderbookEffects::default();
    apply_final_offer_index(state, deltas, entity_id);
    let mut resume_pairs = BTreeSet::new();
    let suppressed = apply_removes(state, deltas, &mut resume_pairs)?;
    let mut cancelled_pairs = BTreeSet::new();
    apply_cancel_requests(state, deltas, &mut effects, &mut cancelled_pairs)?;
    let upserts = sorted_upserts(deltas, entity_id)?;
    let mut effect_slots = (0..upserts.len())
        .map(|_| None)
        .collect::<Vec<Option<OrderbookEffects>>>();
    let mut commands_by_pair = BTreeMap::<String, Vec<(usize, String, SameJOffer)>>::new();
    for (ordinal, (account_id, offer)) in upserts.into_iter().enumerate() {
        if !same_snapshot(state, account_id, offer) {
            continue;
        }
        if suppressed.contains(&(account_id.to_string(), offer.offer_id.clone())) {
            continue;
        }
        if state
            .resolving_offers
            .contains(&(account_id.to_string(), offer.offer_id.clone()))
        {
            continue;
        }
        match materialize(account_id, offer, &context.minimum_trade_size) {
            Ok(materialized) => commands_by_pair
                .entry(materialized.pair_id)
                .or_default()
                .push((ordinal, account_id.to_string(), offer.clone())),
            Err(EntityKernelError::SwapRejected { code }) => {
                let mut rejected = OrderbookEffects::default();
                queue_cancel(
                    state,
                    &mut rejected,
                    account_id,
                    &offer.offer_id,
                    code.to_string(),
                )?;
                effect_slots[ordinal] = Some(rejected);
            }
            Err(error) => return Err(error),
        }
    }

    let mut resumes = BTreeMap::new();
    resume_pairs.extend(released_crossed_pairs(state, debits)?);
    for pair in resume_pairs {
        commands_by_pair.entry(pair.clone()).or_default();
        resumes.insert(pair, effect_slots.len());
        effect_slots.push(None);
    }
    let mut jobs = Vec::with_capacity(commands_by_pair.len());
    for (pair_id, commands) in commands_by_pair {
        let book = state.books.remove(&pair_id);
        let mut keys = commands
            .iter()
            .map(|(_, account_id, offer)| (account_id.clone(), offer.offer_id.clone()))
            .collect::<BTreeSet<_>>();
        if let Some(book) = &book {
            for order_id in book.orders.keys() {
                keys.insert(split_order_id(order_id)?);
            }
        }
        let offers = keys
            .iter()
            .filter_map(|key| {
                state
                    .offers
                    .get(key)
                    .cloned()
                    .map(|offer| (key.clone(), offer))
            })
            .collect();
        let resolving_offers = keys
            .iter()
            .filter(|key| state.resolving_offers.contains(*key))
            .cloned()
            .collect();
        let pair_by_order = book
            .as_ref()
            .map(|book| {
                book.orders
                    .keys()
                    .map(|order_id| (order_id.clone(), pair_id.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let mut pair_state = OrderbookState::empty(state.max_orders_per_pair);
        if let Some(book) = book {
            pair_state.books.insert(pair_id.clone(), book);
        }
        if let Some(dimensions) = state.pair_dimensions.get(&pair_id).copied() {
            pair_state
                .pair_dimensions
                .insert(pair_id.clone(), dimensions);
        }
        pair_state.offers = offers;
        pair_state.resolving_offers = resolving_offers;
        pair_state.pair_by_order = pair_by_order;
        let overrides = pair_state
            .offers
            .iter()
            .filter_map(|(key, offer)| {
                let disposition = if debits.inactive.contains(&key.0) {
                    MakerDisposition::Cancel
                } else if offer.cross_jurisdiction.is_none()
                    && debits.awaits_token(&key.0, offer.want_token_id)
                {
                    MakerDisposition::Suspended
                } else {
                    return None;
                };
                Some((key.clone(), disposition))
            })
            .collect();
        jobs.push(OrderbookPairJob {
            overrides,
            now_ms,
            resumes: resumes
                .remove(&pair_id)
                .map(|ordinal| (ordinal, pair_id.clone()))
                .into_iter()
                .collect(),
            capacity: pair_state
                .offers
                .iter()
                .filter(|(_, offer)| offer.cross_jurisdiction.is_none())
                .map(|((account, _), offer)| {
                    let key = (account.clone(), offer.want_token_id);
                    let available = if debits.awaits_token(&key.0, key.1) {
                        BigInt::from(0)
                    } else {
                        capacity.get(&key).cloned().unwrap_or_default()
                    };
                    (key, available)
                })
                .collect(),
            pair_ids: vec![pair_id],
            state: pair_state,
            commands,
            usd_quote_authority: hub_profile.map(|profile| UsdQuoteAuthority {
                reference_token_id: profile.reference_token_id,
                entity_id: profile.usd_quote_authority_entity_id.clone(),
            }),
            anchored_tokens: anchored_tokens.cloned(),
        });
    }

    Ok(PreparedOrderbookStage {
        effects,
        effect_slots,
        jobs: group_capacity_jobs(jobs),
        cancelled_pairs,
    })
}

pub(crate) fn validate_orderbook_outputs(
    mut prepared: PreparedOrderbookStage,
    pair_results: Vec<OrderbookPairResult>,
) -> Result<ValidatedOrderbookStage, EntityKernelError> {
    let mut first_error = None;
    let mut outcomes = Vec::with_capacity(pair_results.len());
    for result in pair_results {
        match result {
            Ok(outcome) => outcomes.push(outcome),
            Err((ordinal, error)) => {
                if first_error
                    .as_ref()
                    .is_none_or(|(first_ordinal, _)| ordinal < *first_ordinal)
                {
                    first_error = Some((ordinal, error));
                }
            }
        }
    }
    if let Some((_, error)) = first_error {
        return Err(error);
    }
    for outcome in &mut outcomes {
        for (ordinal, command_effects) in std::mem::take(&mut outcome.effects) {
            prepared.effect_slots[ordinal] = Some(command_effects);
        }
    }
    for command_effects in prepared.effect_slots.into_iter().flatten() {
        prepared
            .effects
            .account_txs
            .extend(command_effects.account_txs);
        prepared
            .effects
            .routed_entity_outputs
            .extend(command_effects.routed_entity_outputs);
        prepared
            .effects
            .cross_jurisdiction_fills
            .extend(command_effects.cross_jurisdiction_fills);
        prepared.effects.matched_swaps = prepared
            .effects
            .matched_swaps
            .checked_add(command_effects.matched_swaps)
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_MATCH_COUNT_OVERFLOW"))?;
    }
    Ok(ValidatedOrderbookStage {
        effects: prepared.effects,
        outcomes,
    })
}

/// Same-frame book projection of Hub-internal cross-j fill progress: a
/// terminal order leaves the book, a partial one is resized to the route
/// remainder and released for matching again (TS `updateBookOrderForProgress`).
pub(crate) fn apply_cross_jurisdiction_fill_deltas(
    state: &mut OrderbookState,
    deltas: &[SameJOutputDelta],
) -> Result<(), EntityKernelError> {
    for delta in deltas {
        match delta {
            SameJOutputDelta::Remove {
                account_id,
                offer_id,
            } => {
                remove_committed(state, account_id, offer_id)?;
                let key = (account_id.clone(), offer_id.clone());
                state.offers.remove(&key);
                state.resolving_offers.remove(&key);
            }
            SameJOutputDelta::Upsert { account_id, offer } => {
                let key = (account_id.clone(), offer.offer_id.clone());
                state.offers.insert(key.clone(), offer.as_ref().clone());
                state.resolving_offers.remove(&key);
                // Signed uint16 progress rounds both claims independently. Resize the
                // committed remainder like TS updateBookOrderForProgress; fresh-order
                // quote-lot admission would reject a valid post-fill remainder.
                let route = offer.cross_jurisdiction.as_ref().ok_or_else(|| {
                    EntityKernelError::orderbook("CROSS_J_BOOK_PROGRESS_ROUTE_MISSING")
                })?;
                let market = crate::cross_j::cross_jurisdiction_market(route)?;
                let materialized = project_cross_remainder(account_id, offer, &market)?;
                let pair_id = state
                    .pair_by_order
                    .get(&materialized.order_id)
                    .cloned()
                    .unwrap_or_else(|| materialized.pair_id.clone());
                let book = state.books.get_mut(&pair_id).ok_or_else(|| {
                    EntityKernelError::orderbook("CROSS_J_BOOK_PROGRESS_ORDER_MISSING")
                })?;
                if let Some(order) = book.orders.get(&materialized.order_id).cloned() {
                    if order.qty_lots != materialized.qty_lots {
                        page_tree_mut(&mut book.bid_pages, &mut book.ask_pages, order.side)
                            .reduce(
                                &order.price_ticks,
                                BookPricePageLocation {
                                    sequence: order.page_sequence,
                                    slot: order.page_slot,
                                },
                                &order.order_id,
                                &materialized.qty_lots,
                            )?;
                        if let Some(stored) = book.orders.get_mut(&order.order_id) {
                            stored.qty_lots = materialized.qty_lots.clone();
                        }
                    }
                } else {
                    add_resting(
                        book,
                        AddOrder {
                            order_id: materialized.order_id.clone(),
                            owner_id: materialized.owner_id.clone(),
                            side: materialized.side,
                            price_ticks: offer.price_ticks.clone(),
                            qty_lots: materialized.qty_lots.clone(),
                            time_in_force: 0,
                        },
                    )?;
                    index_order_pair(state, &pair_id, &materialized.order_id);
                }
            }
            SameJOutputDelta::CancelRequest { .. } | SameJOutputDelta::DisputeRemove { .. } => {}
        }
    }
    flush_all_book_pages(state)?;
    Ok(())
}

pub(crate) fn install_orderbook_outputs(
    state: &mut OrderbookState,
    mut validated: ValidatedOrderbookStage,
) -> OrderbookEffects {
    for outcome in validated.outcomes {
        state
            .pair_by_order
            .retain(|_, pair_id| !outcome.pair_ids.contains(pair_id));
        state
            .resolving_offers
            .extend(outcome.state.resolving_offers);
        state.pair_by_order.extend(outcome.state.pair_by_order);
        state.pair_dimensions.extend(outcome.state.pair_dimensions);
        state.books.extend(outcome.state.books);
    }
    std::mem::take(&mut validated.effects)
}

#[cfg(test)]
fn test_capacity(state: &OrderbookState, deltas: &[SameJOutputDelta]) -> OrderbookCapacity {
    let offers = state
        .offers
        .iter()
        .map(|((account, _), offer)| (account, offer))
        .chain(deltas.iter().filter_map(|delta| match delta {
            SameJOutputDelta::Upsert { account_id, offer } => Some((account_id, offer.as_ref())),
            _ => None,
        }));
    offers
        .map(|(account, offer)| {
            (
                (account.clone(), offer.want_token_id),
                BigInt::from(10u8).pow(40),
            )
        })
        .collect()
}

#[cfg(test)]
fn apply_orderbook_outputs(
    state: &mut OrderbookState,
    deltas: &[SameJOutputDelta],
    context: &DeterministicContext,
    entity_id: &str,
) -> Result<OrderbookEffects, EntityKernelError> {
    apply_with_debits(state, deltas, context, entity_id, &Default::default())
}

#[cfg(test)]
fn apply_with_debits(
    state: &mut OrderbookState,
    deltas: &[SameJOutputDelta],
    context: &DeterministicContext,
    entity_id: &str,
    debits: &super::OrderbookDebits,
) -> Result<OrderbookEffects, EntityKernelError> {
    let mut prepared = prepare_orderbook_outputs(
        state,
        deltas,
        context,
        entity_id,
        None,
        None,
        &test_capacity(state, deltas),
        debits,
        0,
    )?;
    let jobs = prepared.take_jobs();
    let results = jobs.into_iter().map(|job| job.apply(context)).collect();
    let validated = validate_orderbook_outputs(prepared, results)?;
    Ok(install_orderbook_outputs(state, validated))
}

#[cfg(test)]
#[path = "tests/book_parity.rs"]
mod book_parity;

#[cfg(test)]
mod tests {
    use super::*;

    struct ReverseOrderbookPairMapper {
        job_counts: Vec<usize>,
    }

    impl ReverseOrderbookPairMapper {
        fn map_pairs(
            &mut self,
            mut jobs: Vec<OrderbookPairJob>,
            context: DeterministicContext,
        ) -> Result<Vec<OrderbookPairResult>, EntityKernelError> {
            self.job_counts.push(jobs.len());
            jobs.reverse();
            Ok(jobs.into_iter().map(|job| job.apply(&context)).collect())
        }
    }

    fn resting_ask(
        account_id: &str,
        offer_id: &str,
        base_token_id: u32,
        base_decimals: u32,
        price_ticks: u32,
        created_height: u64,
    ) -> SameJOffer {
        let give_amount = BigInt::from(10_u8).pow(base_decimals);
        let want_amount = BigInt::from(price_ticks) * BigInt::from(100_u8);
        SameJOffer {
            offer_id: offer_id.to_string(),
            left_entity: account_id.to_string(),
            right_entity: "hub".to_string(),
            give_token_id: base_token_id,
            give_token_decimals: base_decimals,
            give_amount: give_amount.clone(),
            want_token_id: 1,
            want_token_decimals: 6,
            want_amount: want_amount.clone(),
            max_fee: BigInt::from(0),
            min_net_receive: want_amount.clone(),
            price_ticks: BigInt::from(price_ticks),
            time_in_force: Some(0),
            maker_is_left: true,
            created_height,
            quantized_give: give_amount,
            quantized_want: want_amount,
            cross_jurisdiction: None,
        }
    }

    fn resting_bid(account_id: &str, offer_id: &str, created_height: u64) -> SameJOffer {
        resting_bid_at(account_id, offer_id, 25_000_000, created_height)
    }

    fn resting_bid_at(
        account_id: &str,
        offer_id: &str,
        price: u32,
        created_height: u64,
    ) -> SameJOffer {
        let ask = resting_ask(account_id, offer_id, 2, 18, price, created_height);
        let max_fee = &ask.give_amount / BigInt::from(100_u8);
        SameJOffer {
            give_token_id: ask.want_token_id,
            give_token_decimals: ask.want_token_decimals,
            give_amount: ask.want_amount.clone(),
            want_token_id: ask.give_token_id,
            want_token_decimals: ask.give_token_decimals,
            want_amount: ask.give_amount.clone(),
            min_net_receive: &ask.give_amount - &max_fee,
            max_fee,
            quantized_give: ask.want_amount,
            quantized_want: ask.give_amount,
            ..ask
        }
    }

    fn upsert(account_id: &str, offer: &SameJOffer) -> SameJOutputDelta {
        SameJOutputDelta::Upsert {
            account_id: account_id.to_string(),
            offer: Box::new(offer.clone()),
        }
    }

    #[test]
    fn pending_debit_suspends_a_resting_maker_until_its_ack() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let ask = resting_ask("a", "ask", 2, 18, 25_000_000, 1);
        let bid = resting_bid("b", "bid", 2);
        apply_orderbook_outputs(&mut state, &[upsert("a", &ask)], &context, "hub").unwrap();
        let apply = |state: &mut OrderbookState,
                     deltas: &[SameJOutputDelta],
                     debits: &super::super::OrderbookDebits| {
            apply_with_debits(state, deltas, &context, "hub", debits).unwrap()
        };
        let mut debits = super::super::OrderbookDebits::default();
        debits.pending.insert(("a".into(), ask.want_token_id));
        let held = apply(&mut state, &[upsert("b", &bid)], &debits);
        assert!(held.account_txs.is_empty());
        assert!(state.resolving_offers.is_empty());
        assert_eq!(state.books.values().next().unwrap().orders.len(), 2);
        debits.released.insert(("a".into(), "ask".into()));
        assert!(apply(&mut state, &[], &debits).account_txs.is_empty());
        debits.pending.clear();
        debits.pending.insert(("a".into(), ask.give_token_id));
        let resumed = apply(&mut state, &[], &debits);
        assert_eq!(resumed.account_txs.len(), 2);
        assert_eq!(resumed.matched_swaps, 1);
        assert!(apply(&mut state, &[], &debits).account_txs.is_empty());
        assert_eq!(state.books.values().next().unwrap().trade_count, 1);
    }

    #[test]
    fn ack_cannot_trade_with_an_inactive_counterparty_on_either_side() {
        let context = DeterministicContext::hlt_default();
        let ask = resting_ask("a", "ask", 2, 18, 25_000_000, 1);
        let bid = resting_bid("b", "bid", 2);
        for (inactive, released, offer) in [("a", "b", "bid"), ("b", "a", "ask")] {
            let mut state = OrderbookState::empty(20_000);
            apply_orderbook_outputs(&mut state, &[upsert("a", &ask)], &context, "hub").unwrap();
            let mut held = super::super::OrderbookDebits::default();
            held.pending.insert(("a".into(), ask.want_token_id));
            apply_with_debits(&mut state, &[upsert("b", &bid)], &context, "hub", &held).unwrap();
            let before = state.books.clone();
            let mut debits = super::super::OrderbookDebits::default();
            debits.released.insert((released.into(), offer.into()));
            debits.observe_account(inactive, false, false, BTreeSet::new());
            let result = apply_with_debits(&mut state, &[], &context, "hub", &debits).unwrap();
            assert_eq!(result.matched_swaps, 0);
            assert!(result.account_txs.is_empty());
            assert!(state.resolving_offers.is_empty());
            assert_eq!(state.books, before);
            assert_eq!(state.pair_by_order.len(), 2);
        }
    }

    #[test]
    fn idle_ack_resume_preserves_inactive_bid_and_pair_index_before_dust() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        // The canonical 1/2 market has 18/6 decimals. The bids are each
        // 10,000 lots at 25,000,001 ticks (minimum exact fill 10,000 lots).
        // The incoming ask is 5,000 lots at 25,000,000 (minimum one lot).
        let scale = |mut offer: SameJOffer, divisor: u32| {
            offer.give_amount /= divisor;
            offer.want_amount /= divisor;
            offer.quantized_give = offer.give_amount.clone();
            offer.quantized_want = offer.want_amount.clone();
            offer.max_fee = &offer.want_amount / 100_u32;
            offer.min_net_receive = &offer.want_amount - &offer.max_fee;
            offer
        };
        let first = scale(resting_bid_at("a", "bid", 25_000_001, 1), 100);
        let second = scale(resting_bid_at("b", "bid", 25_000_001, 2), 100);
        let ask = scale(resting_ask("c", "ask", 2, 18, 25_000_000, 3), 200);
        let bids = [upsert("a", &first), upsert("b", &second)];
        apply_orderbook_outputs(&mut state, &bids, &context, "hub").unwrap();
        let mut debits = super::super::OrderbookDebits::default();
        debits.pending.insert(("a".into(), first.want_token_id));
        debits.pending.insert(("b".into(), second.want_token_id));
        let held =
            apply_with_debits(&mut state, &[upsert("c", &ask)], &context, "hub", &debits).unwrap();
        assert!(held.account_txs.is_empty());
        assert_eq!(state.books["1/2"].orders.len(), 3);

        debits.pending.clear();
        debits.observe_account("a", false, false, BTreeSet::new());
        debits.released.insert(("b".into(), "bid".into()));
        assert!(
            released_crossed_pairs(&state, &debits)
                .unwrap()
                .contains("1/2")
        );
        let before = state.clone();
        let result = apply_with_debits(&mut state, &[], &context, "hub", &debits).unwrap();
        assert!(result.account_txs.is_empty());
        assert_eq!(result.matched_swaps, 0);
        assert_eq!(state.pair_by_order, before.pair_by_order);
        assert_eq!(state.books, before.books);
    }

    #[test]
    fn incoming_bid_prunes_inactive_ask_without_a_resolve() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let ask = resting_ask("a", "ask", 2, 18, 25_000_000, 1);
        let bid = resting_bid("b", "bid", 2);
        apply_orderbook_outputs(&mut state, &[upsert("a", &ask)], &context, "hub").unwrap();
        let mut debits = super::super::OrderbookDebits::default();
        debits.observe_account("a", false, false, BTreeSet::new());
        let result =
            apply_with_debits(&mut state, &[upsert("b", &bid)], &context, "hub", &debits).unwrap();
        assert_eq!(result.matched_swaps, 0);
        assert!(result.account_txs.is_empty());
        assert!(state.resolving_offers.is_empty());
        let book = state.books.values().next().unwrap();
        assert_eq!(book.trade_count, 0);
        assert_eq!(book.orders.len(), 1);
        assert!(book.orders.contains_key("b:bid"));
        assert_eq!(state.pair_by_order.len(), 1);
        assert!(state.pair_by_order.contains_key("b:bid"));
    }

    #[test]
    fn ack_sweeps_the_new_band_before_draining_the_crossing() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let ask = resting_ask("a", "ask", 2, 18, 25_000_000, 1);
        let low = resting_bid_at("c", "low", 18_000_000, 2);
        let high = resting_bid_at("d", "high", 27_500_000, 3);
        let initial = [upsert("a", &ask), upsert("c", &low)];
        apply_orderbook_outputs(&mut state, &initial, &context, "hub").unwrap();
        let mut debits = super::super::OrderbookDebits::default();
        debits.pending.insert(("a".into(), ask.want_token_id));
        let held =
            apply_with_debits(&mut state, &[upsert("d", &high)], &context, "hub", &debits).unwrap();
        assert!(held.account_txs.is_empty());
        assert_eq!(state.books.values().next().unwrap().orders.len(), 3);

        // The high bid entered at a midpoint of 21.5M. Its new midpoint
        // with the suspended ask is 26.25M, lifting the floor to 18.375M.
        debits.pending.clear();
        debits.released.insert(("a".into(), "ask".into()));
        let resumed = apply_with_debits(&mut state, &[], &context, "hub", &debits).unwrap();
        assert_eq!(resumed.matched_swaps, 1);
        assert!(matches!(
            resumed.account_txs.as_slice(),
            [(account, AccountTx::SwapResolve {
                offer_id,
                fill_ratio: 0,
                cancel_remainder: true,
                comment: Some(comment),
                ..
            }), _, _] if account == "c" && offer_id == "low" && comment == "outside-anchor-band:18000000"
        ));
        assert!(state.books.values().next().unwrap().orders.is_empty());
    }

    #[test]
    fn a_released_resting_order_trades_below_the_minimum_trade_size() {
        let mut context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let ask = resting_ask("a", "ask", 2, 18, 25_000_000, 1);
        let bid = resting_bid("b", "bid", 2);
        let mut debits = super::super::OrderbookDebits::default();
        debits.settling.insert("a".into());
        let deltas = [upsert("a", &ask), upsert("b", &bid)];
        let held = apply_with_debits(&mut state, &deltas, &context, "hub", &debits).unwrap();
        assert_eq!(held.matched_swaps, 0, "a settlement suspends its Account");

        // Entry gates bind new offers only.
        context.minimum_trade_size = &ask.want_amount * 2;
        debits.settling.clear();
        debits.released.insert(("a".into(), "ask".into()));
        let resumed = apply_with_debits(&mut state, &[], &context, "hub", &debits).unwrap();
        assert_eq!(resumed.matched_swaps, 1);
        assert_eq!(resumed.account_txs.len(), 2);
    }

    #[test]
    fn removal_and_upsert_share_one_sweep_and_resume_in_sequence_order() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let ask = resting_ask("a", "ask", 2, 18, 25_000_000, 1);
        let older = resting_ask("z", "older", 2, 18, 27_900_000, 2);
        let low = resting_bid_at("c", "low", 18_000_000, 3);
        let removed = resting_ask("r", "remove", 2, 18, 26_000_000, 4);
        let initial = [
            upsert("a", &ask),
            upsert("z", &older),
            upsert("c", &low),
            upsert("r", &removed),
        ];
        apply_orderbook_outputs(&mut state, &initial, &context, "hub").unwrap();
        let mut debits = super::super::OrderbookDebits::default();
        debits.pending.insert(("a".into(), ask.want_token_id));
        let deltas = [
            SameJOutputDelta::Remove {
                account_id: "r".into(),
                offer_id: "remove".into(),
            },
            upsert("d", &resting_bid_at("d", "high", 27_500_000, 5)),
        ];
        // The upsert swept at 21.5M. The wake should check z (older than c)
        // without sweeping again at 26.25M or admitting c as the seed.
        let resumed = apply_with_debits(&mut state, &deltas, &context, "hub", &debits).unwrap();
        assert!(resumed.account_txs.is_empty());
        assert_eq!(state.books.values().next().unwrap().orders.len(), 4);
    }

    #[test]
    fn committed_removal_wakes_the_remaining_crossing_once() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let removed = resting_ask("a", "remove", 2, 18, 25_000_000, 1);
        let ask = resting_ask("b", "ask", 2, 18, 25_000_000, 2);
        let bid = resting_bid("c", "bid", 3);
        let apply = |state: &mut OrderbookState, deltas: &[SameJOutputDelta]| {
            apply_orderbook_outputs(state, deltas, &context, "hub").unwrap()
        };
        apply(&mut state, &[upsert("a", &removed), upsert("b", &ask)]);
        state.resolving_offers.extend(state.offers.keys().cloned());
        assert!(
            apply(&mut state, &[upsert("c", &bid)])
                .account_txs
                .is_empty()
        );
        state.resolving_offers.clear();

        let remove = |offer_id: &str| SameJOutputDelta::Remove {
            account_id: "a".into(),
            offer_id: offer_id.into(),
        };
        assert!(
            apply(&mut state, &[remove("absent")])
                .account_txs
                .is_empty()
        );
        let resumed = apply(&mut state, &[remove("remove")]);
        assert_eq!(resumed.matched_swaps, 1);
        assert_eq!(resumed.account_txs.len(), 2);
        assert!(
            apply(&mut state, &[remove("remove")])
                .account_txs
                .is_empty()
        );
        let book = state.books.values().next().unwrap();
        assert_eq!(book.trade_count, 1);
        assert!(book.orders.is_empty());
    }

    #[test]
    fn identical_offer_drains_all_eligible_crossings() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let ask1 = resting_ask("a", "ask1", 2, 18, 25_000_000, 1);
        let ask2 = resting_ask("b", "ask2", 2, 18, 25_000_000, 2);
        let bid1 = resting_bid("c", "bid1", 3);
        let bid2 = resting_bid("d", "bid2", 4);
        apply_orderbook_outputs(
            &mut state,
            &[upsert("a", &ask1), upsert("b", &ask2)],
            &context,
            "hub",
        )
        .unwrap();
        state.resolving_offers.insert(("a".into(), "ask1".into()));
        state.resolving_offers.insert(("b".into(), "ask2".into()));
        apply_orderbook_outputs(
            &mut state,
            &[upsert("c", &bid1), upsert("d", &bid2)],
            &context,
            "hub",
        )
        .unwrap();
        state.resolving_offers.clear();
        let effects =
            apply_orderbook_outputs(&mut state, &[upsert("a", &ask1)], &context, "hub").unwrap();
        assert_eq!(effects.account_txs.len(), 4);
        assert_eq!(state.books.values().next().unwrap().trade_count, 2);
    }

    #[test]
    fn rejected_first_fok_cannot_commit_pair_dimensions() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let mut offer = resting_ask("a", "fok", 2, 18, 25_000_000, 1);
        offer.time_in_force = Some(2);
        let effects =
            apply_orderbook_outputs(&mut state, &[upsert("a", &offer)], &context, "hub").unwrap();
        assert_eq!(effects.account_txs.len(), 1);
        assert!(state.books.is_empty());
        assert!(state.pair_dimensions.is_empty());
    }

    #[test]
    fn wrong_first_decimals_do_not_poison_pair() {
        let context = DeterministicContext::hlt_default();
        let mut state = OrderbookState::empty(20_000);
        let wrong = resting_ask("a", "wrong", 2, 6, 25_000_000, 1);
        let effects =
            apply_orderbook_outputs(&mut state, &[upsert("a", &wrong)], &context, "hub").unwrap();
        assert!(state.pair_dimensions.is_empty());
        assert!(state.books.is_empty());
        assert_eq!(effects.account_txs.len(), 1);
        let valid = resting_ask("b", "valid", 2, 18, 25_000_000, 2);
        apply_orderbook_outputs(&mut state, &[upsert("b", &valid)], &context, "hub").unwrap();
        assert_eq!(state.books.values().next().unwrap().orders.len(), 1);
    }

    #[test]
    fn crossed_resume_never_trades_a_suspended_resting_taker() {
        let context = DeterministicContext::hlt_default();
        let ask = resting_ask("account-a", "ask", 2, 18, 25_000_000, 1);
        let bid = resting_bid("account-b", "bid", 2);
        let mut state = OrderbookState::empty(20_000);
        apply_orderbook_outputs(&mut state, &[upsert("account-a", &ask)], &context, "hub")
            .expect("ask rests");
        // The ask has a queued resolve, so the bid skips it and rests crossed.
        state
            .resolving_offers
            .insert(("account-a".to_string(), "ask".to_string()));
        apply_orderbook_outputs(&mut state, &[upsert("account-b", &bid)], &context, "hub")
            .expect("bid rests crossed");
        // Next frame the ask's resolve commits unchanged while the newer bid
        // now carries its own queued resolve. The bid is not an eligible taker.
        state
            .resolving_offers
            .insert(("account-b".to_string(), "bid".to_string()));
        let effects =
            apply_orderbook_outputs(&mut state, &[upsert("account-a", &ask)], &context, "hub")
                .expect("resume must not trade a suspended taker");

        assert!(effects.account_txs.is_empty());
        let book = state.books.values().next().expect("pair book");
        assert_eq!(book.trade_count, 0);
        assert_eq!(book.orders.len(), 2);
    }

    #[test]
    fn full_book_cancels_the_offer_instead_of_halting() {
        let context = DeterministicContext::hlt_default();
        let resting = resting_ask("account-a", "resting", 2, 18, 25_000_000, 1);
        let incoming = resting_ask("account-b", "incoming", 2, 18, 25_100_000, 2);
        let mut state = OrderbookState::empty(1);
        apply_orderbook_outputs(
            &mut state,
            &[upsert("account-a", &resting)],
            &context,
            "hub",
        )
        .expect("first ask rests");
        let books = state.books.clone();
        let effects = apply_orderbook_outputs(
            &mut state,
            &[upsert("account-b", &incoming)],
            &context,
            "hub",
        )
        .expect("a full book is a per-offer cancel, never a halt");

        assert_eq!(state.books, books);
        assert!(matches!(
            effects.account_txs.as_slice(),
            [(account_id, AccountTx::SwapResolve {
                offer_id,
                fill_ratio: 0,
                cancel_remainder: true,
                comment: Some(comment),
                ..
            })] if account_id == "account-b" && offer_id == "incoming" && comment == "book-full:1"
        ));
        assert!(
            state
                .resolving_offers
                .contains(&("account-b".to_string(), "incoming".to_string()))
        );
    }

    #[test]
    fn usd_reference_ask_authority_excludes_other_makers_and_cross_jurisdiction() {
        let authority = UsdQuoteAuthority {
            reference_token_id: 1,
            entity_id: "maker".to_string(),
        };
        let mut offer = resting_ask("maker", "authority-ask", 2, 18, 25_000_000, 1);
        let materialized = materialize("maker", &offer, &BigInt::from(0)).expect("same-J ask");
        assert!(is_authorized_usd_reference_ask(
            Some(&authority),
            &materialized,
            &offer
        ));

        let other_authority = UsdQuoteAuthority {
            entity_id: "other".to_string(),
            ..authority.clone()
        };
        assert!(!is_authorized_usd_reference_ask(
            Some(&other_authority),
            &materialized,
            &offer
        ));

        offer.cross_jurisdiction = Some(xln_rscore_protocol::CanonicalValue::Object(Vec::new()));
        assert!(!is_authorized_usd_reference_ask(
            Some(&authority),
            &materialized,
            &offer
        ));
    }

    #[test]
    fn the_first_order_of_a_cross_book_sets_its_width() {
        let dimensions = PairDimensions {
            base_token_decimals: 18,
            quote_token_decimals: 6,
        };
        let (policy, _) = canonical_pair_policy(5, 1, dimensions);
        let ask = resting_ask("maker", "ask", 5, 18, 200, 1);
        let bid = SameJOffer {
            give_token_id: ask.want_token_id,
            want_token_id: ask.give_token_id,
            ..ask.clone()
        };
        let cross = |offer: &SameJOffer| SameJOffer {
            cross_jurisdiction: Some(xln_rscore_protocol::CanonicalValue::Object(Vec::new())),
            ..offer.clone()
        };
        let width = |offer: &SameJOffer| new_book_width(offer, dimensions, &policy);
        assert_eq!([width(&ask), width(&bid)], [10, 10]);
        assert_eq!([width(&cross(&ask)), width(&cross(&bid))], [10, 10_000]);
    }

    fn book_order(order_id: &str) -> BookOrder {
        BookOrder {
            order_id: order_id.to_string(),
            owner_id: "owner".to_string(),
            side: Side::Bid,
            price_ticks: BigInt::from(1),
            qty_lots: BigInt::from(1),
            seq: 1,
            page_sequence: 0,
            page_slot: 0,
        }
    }

    fn index_price(book: &mut BookState, side: Side, price: u32, seq: u64, id: &str) {
        match side {
            Side::Bid => {
                book.bids
                    .insert((Reverse(BigInt::from(price)), seq), id.to_string());
            }
            Side::Ask => {
                book.asks.insert((BigInt::from(price), seq), id.to_string());
            }
        }
    }

    #[test]
    fn band_sweep_uses_only_strict_outlier_price_ranges() {
        let mut book = BookState::empty(20_000, 100);
        for side in [Side::Bid, Side::Ask] {
            index_price(&mut book, side, 9, 1, &format!("{side:?}-low"));
            index_price(&mut book, side, 10, 2, &format!("{side:?}-min"));
            index_price(&mut book, side, 15, 3, &format!("{side:?}-mid"));
            index_price(&mut book, side, 20, 4, &format!("{side:?}-max"));
            index_price(&mut book, side, 21, 5, &format!("{side:?}-high"));
        }
        let actual = out_of_band_order_ids(&book, &BigInt::from(10), &BigInt::from(20))
            .into_iter()
            .collect::<BTreeSet<_>>();
        assert_eq!(
            actual,
            ["Ask-high", "Ask-low", "Bid-high", "Bid-low"]
                .into_iter()
                .map(str::to_string)
                .collect()
        );
    }

    #[test]
    fn pair_index_updates_only_orders_changed_by_match_events() {
        let pair_id = "1/2";
        let mut state = OrderbookState::empty(20_000);
        let mut book = BookState::empty(20_000, 100);
        book.orders.insert("taker".to_string(), book_order("taker"));
        state.books.insert(pair_id.to_string(), book);
        for index in 0..4_096 {
            state
                .pair_by_order
                .insert(format!("unrelated-{index}"), "9/10".to_string());
        }
        state
            .pair_by_order
            .insert("full-maker".to_string(), pair_id.to_string());
        state
            .pair_by_order
            .insert("partial-maker".to_string(), pair_id.to_string());

        apply_pair_index_events(
            &mut state,
            pair_id,
            "taker",
            &[
                BookEvent::Trade {
                    price: BigInt::from(1),
                    qty: BigInt::from(5),
                    maker_order_id: "full-maker".to_string(),
                    taker_order_id: "taker".to_string(),
                    maker_qty_before: BigInt::from(5),
                    taker_qty_total: BigInt::from(8),
                },
                BookEvent::Trade {
                    price: BigInt::from(1),
                    qty: BigInt::from(3),
                    maker_order_id: "partial-maker".to_string(),
                    taker_order_id: "taker".to_string(),
                    maker_qty_before: BigInt::from(7),
                    taker_qty_total: BigInt::from(8),
                },
            ],
        );

        assert!(!state.pair_by_order.contains_key("full-maker"));
        assert_eq!(state.pair_by_order["partial-maker"], pair_id);
        assert_eq!(state.pair_by_order["taker"], pair_id);
        assert_eq!(state.pair_by_order["unrelated-4095"], "9/10");
        assert_eq!(state.pair_by_order.len(), 4_098);

        state.books.get_mut(pair_id).unwrap().orders.remove("taker");
        apply_pair_index_events(&mut state, pair_id, "taker", &[]);
        assert!(!state.pair_by_order.contains_key("taker"));
        assert_eq!(state.pair_by_order.len(), 4_097);
    }

    #[test]
    fn same_j_book_restore_requires_committed_pair_dimensions() {
        let mut state = OrderbookState::empty(20_000);
        apply_orderbook_outputs(
            &mut state,
            &[SameJOutputDelta::Upsert {
                account_id: "account-a".to_string(),
                offer: Box::new(resting_ask(
                    "account-a",
                    "same-j-dimensions",
                    2,
                    18,
                    25_000_000,
                    1,
                )),
            }],
            &DeterministicContext::hlt_default(),
            "hub",
        )
        .expect("accepted same-J offer");
        let mut snapshot = state.snapshot().expect("same-J snapshot");
        assert_eq!(snapshot.books.len(), 1);
        assert_eq!(snapshot.pair_dimensions.len(), 1);
        assert_eq!(OrderbookState::restore(snapshot.clone()).unwrap(), state);
        snapshot.pair_dimensions.clear();
        assert!(
            OrderbookState::restore(snapshot)
                .unwrap_err()
                .to_string()
                .contains("ORDERBOOK_PAIR_DIMENSIONS_MISSING"),
            "Cross-J route dimensions do not make same-J metadata optional",
        );
    }

    #[test]
    fn rejected_first_offer_does_not_publish_an_empty_pair() {
        let account_id = "0x0000000000000000000000000000000000000001";
        let hub_id = "0x0000000000000000000000000000000000000002";
        let give = BigInt::from(10_u8).pow(18);
        let want = BigInt::from(400_u32);
        let offer = SameJOffer {
            offer_id: "outside-band".to_string(),
            left_entity: account_id.to_string(),
            right_entity: hub_id.to_string(),
            give_token_id: 2,
            give_token_decimals: 18,
            give_amount: give.clone(),
            want_token_id: 1,
            want_token_decimals: 6,
            want_amount: want.clone(),
            max_fee: BigInt::from(0),
            min_net_receive: want.clone(),
            price_ticks: BigInt::from(4),
            time_in_force: Some(0),
            maker_is_left: true,
            created_height: 1,
            quantized_give: give,
            quantized_want: want,
            cross_jurisdiction: None,
        };
        let mut state = OrderbookState::empty(20_000);

        let effects = apply_orderbook_outputs(
            &mut state,
            &[SameJOutputDelta::Upsert {
                account_id: account_id.to_string(),
                offer: Box::new(offer),
            }],
            &DeterministicContext::hlt_default(),
            hub_id,
        )
        .expect("outside-band offer is a typed cancellation");

        assert!(state.books.is_empty());
        assert!(state.pair_dimensions.is_empty());
        assert_eq!(effects.account_txs.len(), 1);
        assert!(matches!(
            &effects.account_txs[0].1,
            AccountTx::SwapResolve { comment: Some(comment), .. }
                if comment == "outside-anchor-band:4"
        ));
    }

    #[test]
    fn shared_account_capacity_groups_pair_jobs_in_input_order() {
        let asks = [
            resting_ask("shared", "second-pair", 4, 6, 1_200, 1),
            resting_ask("shared", "first-pair", 2, 18, 25_000_000, 2),
        ];
        let deltas = asks
            .iter()
            .map(|offer| upsert("shared", offer))
            .collect::<Vec<_>>();
        let mut state = OrderbookState::empty(20_000);
        let capacity = test_capacity(&state, &deltas);
        let mut prepared = prepare_orderbook_outputs(
            &mut state,
            &deltas,
            &DeterministicContext::hlt_default(),
            "hub",
            None,
            None,
            &capacity,
            &Default::default(),
            0,
        )
        .unwrap();
        let jobs = prepared.take_jobs();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].pair_ids.len(), 2);
        assert_eq!(jobs[0].capacity.len(), 1);
        assert_eq!(
            jobs[0]
                .commands
                .iter()
                .map(|(ordinal, _, _)| *ordinal)
                .collect::<Vec<_>>(),
            vec![0, 1]
        );
    }

    #[test]
    fn independent_pairs_are_identical_when_worker_completion_order_reverses() {
        let deltas = vec![
            SameJOutputDelta::Upsert {
                account_id: "account-b".to_string(),
                offer: Box::new(resting_ask("account-b", "pair-4-1", 4, 6, 1_200, 2)),
            },
            SameJOutputDelta::Upsert {
                account_id: "account-a".to_string(),
                offer: Box::new(resting_ask("account-a", "pair-2-1", 2, 18, 25_000_000, 1)),
            },
        ];
        let context = DeterministicContext::hlt_default();
        let mut sequential = OrderbookState::empty(20_000);
        let sequential_effects = apply_orderbook_outputs(&mut sequential, &deltas, &context, "hub")
            .expect("sequential pairs");
        let mut reversed = OrderbookState::empty(20_000);
        let mut mapper = ReverseOrderbookPairMapper {
            job_counts: Vec::new(),
        };
        let mut prepared = prepare_orderbook_outputs(
            &mut reversed,
            &deltas,
            &context,
            "hub",
            None,
            None,
            &test_capacity(&sequential, &deltas),
            &Default::default(),
            0,
        )
        .expect("prepare");
        let jobs = prepared.take_jobs();
        let results = mapper
            .map_pairs(jobs, context.clone())
            .expect("reverse jobs");
        let validated = validate_orderbook_outputs(prepared, results).expect("validate");
        let reversed_effects = install_orderbook_outputs(&mut reversed, validated);

        assert_eq!(mapper.job_counts, vec![2]);
        assert_eq!(reversed, sequential);
        assert_eq!(reversed_effects.account_txs, sequential_effects.account_txs);
        assert_eq!(
            reversed_effects.cross_jurisdiction_fills.len(),
            sequential_effects.cross_jurisdiction_fills.len(),
        );
        assert_eq!(
            reversed_effects.matched_swaps,
            sequential_effects.matched_swaps
        );
    }

    #[test]
    fn same_round_dispute_removal_suppresses_deferred_upsert() {
        let account_id = "account-a";
        let offer = resting_ask(account_id, "disputed", 2, 18, 25_000_000, 1);
        let deltas = vec![
            SameJOutputDelta::Upsert {
                account_id: account_id.to_string(),
                offer: Box::new(offer.clone()),
            },
            SameJOutputDelta::DisputeRemove {
                account_id: account_id.to_string(),
                offer_id: offer.offer_id.clone(),
            },
        ];
        let mut state = OrderbookState::empty(20_000);
        apply_orderbook_outputs(
            &mut state,
            &deltas,
            &DeterministicContext::hlt_default(),
            "hub",
        )
        .expect("dispute removal");

        assert!(state.books.is_empty());
        assert!(state.pair_by_order.is_empty());
        assert_eq!(
            state
                .offers
                .get(&(account_id.to_string(), offer.offer_id.clone())),
            Some(&offer),
            "Account snapshot remains authoritative while the transient same-round suppression prevents resurrection",
        );
    }

    #[test]
    fn cached_existing_book_respects_pending_debit_override_on_newly_rested_order() {
        let context = DeterministicContext::hlt_default();
        let high_ask = resting_ask("account-a", "high-ask", 2, 18, 26_000_000, 1);
        let bid = resting_bid("account-b", "bid-b", 2);
        let crossing_ask = resting_ask("account-c", "cross-ask", 2, 18, 25_000_000, 3);
        let mut debits = super::super::OrderbookDebits::default();
        debits
            .pending
            .insert(("account-b".to_string(), bid.want_token_id));

        let mut existing = OrderbookState::empty(20_000);
        apply_orderbook_outputs(
            &mut existing,
            &[upsert("account-a", &high_ask)],
            &context,
            "hub",
        )
        .expect("seed existing book");
        let existing_effects = apply_with_debits(
            &mut existing,
            &[
                upsert("account-b", &bid),
                upsert("account-c", &crossing_ask),
            ],
            &context,
            "hub",
            &debits,
        )
        .expect("apply on existing book");

        assert!(existing_effects.account_txs.is_empty());
        assert_eq!(existing_effects.matched_swaps, 0);
        assert_eq!(existing.books.values().next().unwrap().orders.len(), 3);

        let mut fresh = OrderbookState::empty(20_000);
        let fresh_effects = apply_with_debits(
            &mut fresh,
            &[
                upsert("account-a", &high_ask),
                upsert("account-b", &bid),
                upsert("account-c", &crossing_ask),
            ],
            &context,
            "hub",
            &debits,
        )
        .expect("apply on fresh book");

        assert_eq!(existing_effects.account_txs, fresh_effects.account_txs);
        assert_eq!(existing, fresh);
    }

    #[test]
    fn cached_existing_book_respects_inactive_override_on_newly_rested_order() {
        let context = DeterministicContext::hlt_default();
        let high_ask = resting_ask("account-a", "high-ask", 2, 18, 26_000_000, 1);
        let bid = resting_bid("account-b", "bid-b", 2);
        let crossing_ask = resting_ask("account-c", "cross-ask", 2, 18, 25_000_000, 3);
        let mut debits = super::super::OrderbookDebits::default();
        debits.inactive.insert("account-b".to_string());

        let mut existing = OrderbookState::empty(20_000);
        apply_orderbook_outputs(
            &mut existing,
            &[upsert("account-a", &high_ask)],
            &context,
            "hub",
        )
        .expect("seed existing book");
        let existing_effects = apply_with_debits(
            &mut existing,
            &[
                upsert("account-b", &bid),
                upsert("account-c", &crossing_ask),
            ],
            &context,
            "hub",
            &debits,
        )
        .expect("apply on existing book");

        assert!(existing_effects.account_txs.is_empty());
        assert_eq!(existing_effects.matched_swaps, 0);
        let existing_book = existing.books.values().next().unwrap();
        assert!(!existing_book.orders.contains_key("account-b:bid-b"));
        assert!(existing_book.orders.contains_key("account-c:cross-ask"));

        let mut fresh = OrderbookState::empty(20_000);
        let fresh_effects = apply_with_debits(
            &mut fresh,
            &[
                upsert("account-a", &high_ask),
                upsert("account-b", &bid),
                upsert("account-c", &crossing_ask),
            ],
            &context,
            "hub",
            &debits,
        )
        .expect("apply on fresh book");

        assert_eq!(existing_effects.account_txs, fresh_effects.account_txs);
        assert_eq!(existing, fresh);
    }

    #[test]
    fn unanchored_catalog_slot_skips_policy_mid_band() {
        let context = DeterministicContext {
            pair_policies: BTreeMap::new(),
            ..DeterministicContext::hlt_default()
        };
        // Parse `{asset: "TRX", tokenId: 1}` + `{asset: "WETH", tokenId: 2}` through
        // `usd_token_anchors_from_jurisdiction`: only slot 2 matches its catalog symbol.
        let jurisdiction = xln_rscore_protocol::CanonicalValue::Object(vec![(
            "usdReferenceTokens".into(),
            xln_rscore_protocol::CanonicalValue::Array(vec![
                xln_rscore_protocol::CanonicalValue::Object(vec![
                    (
                        "asset".into(),
                        xln_rscore_protocol::CanonicalValue::String("TRX".into()),
                    ),
                    (
                        "tokenId".into(),
                        xln_rscore_protocol::CanonicalValue::Number(
                            xln_rscore_protocol::CanonicalNumber::from_u32(1),
                        ),
                    ),
                    (
                        "address".into(),
                        xln_rscore_protocol::CanonicalValue::String(format!(
                            "0x{}",
                            "11".repeat(20)
                        )),
                    ),
                ]),
                xln_rscore_protocol::CanonicalValue::Object(vec![
                    (
                        "asset".into(),
                        xln_rscore_protocol::CanonicalValue::String("WETH".into()),
                    ),
                    (
                        "tokenId".into(),
                        xln_rscore_protocol::CanonicalValue::Number(
                            xln_rscore_protocol::CanonicalNumber::from_u32(2),
                        ),
                    ),
                    (
                        "address".into(),
                        xln_rscore_protocol::CanonicalValue::String(format!(
                            "0x{}",
                            "22".repeat(20)
                        )),
                    ),
                ]),
            ]),
        )]);
        let parsed = crate::consensus::usd_token_anchors_from_jurisdiction(Some(&jurisdiction))
            .expect("parse jurisdiction");
        let anchored = parsed.catalog_slot_token_ids().clone();
        assert_eq!(anchored, BTreeSet::from([2_u32]));
        let far_ask = resting_ask("account-a", "far-ask", 2, 18, 90_000_000, 1);
        let deltas = [upsert("account-a", &far_ask)];

        let mut unanchored_state = OrderbookState::empty(20_000);
        let unanchored_capacity = test_capacity(&unanchored_state, &deltas);
        let mut prepared = prepare_orderbook_outputs(
            &mut unanchored_state,
            &deltas,
            &context,
            "hub",
            None,
            Some(&anchored),
            &unanchored_capacity,
            &Default::default(),
            0,
        )
        .expect("prepare unanchored");
        let jobs = prepared.take_jobs();
        let results = jobs.into_iter().map(|job| job.apply(&context)).collect();
        let validated = validate_orderbook_outputs(prepared, results).expect("validate");
        let effects = install_orderbook_outputs(&mut unanchored_state, validated);
        assert!(effects.account_txs.is_empty());
        let book = unanchored_state.books.values().next().expect("book rested");
        assert!(book.orders.contains_key("account-a:far-ask"));

        // With both catalog slots anchored, the same off-band ask is cancelled.
        let both_anchored = BTreeSet::from([1_u32, 2_u32]);
        let mut anchored_state = OrderbookState::empty(20_000);
        let anchored_capacity = test_capacity(&anchored_state, &deltas);
        let mut prepared = prepare_orderbook_outputs(
            &mut anchored_state,
            &deltas,
            &context,
            "hub",
            None,
            Some(&both_anchored),
            &anchored_capacity,
            &Default::default(),
            0,
        )
        .expect("prepare anchored");
        let jobs = prepared.take_jobs();
        let results = jobs.into_iter().map(|job| job.apply(&context)).collect();
        let validated = validate_orderbook_outputs(prepared, results).expect("validate");
        let effects = install_orderbook_outputs(&mut anchored_state, validated);
        assert_eq!(effects.account_txs.len(), 1);
    }

    #[test]
    fn cross_j_maker_honors_inactive_override_and_route_expiry_without_awaits_token_suspend() {
        use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};
        let obj = |entries: Vec<(&str, CanonicalValue)>| {
            CanonicalValue::Object(
                entries
                    .into_iter()
                    .map(|(k, v)| (k.to_string(), v))
                    .collect(),
            )
        };
        let s = |v: &str| CanonicalValue::String(v.into());
        let n = |v: u64| CanonicalValue::Number(CanonicalNumber::try_from_u64(v).unwrap());
        let mut offer = resting_ask(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            "cross-1",
            2,
            18,
            25_000_000,
            1,
        );
        offer.give_amount = BigInt::from(40_000_000_000_000_000_u64);
        offer.want_amount = BigInt::from(100_000_000_u64);
        offer.min_net_receive = offer.want_amount.clone();
        offer.cross_jurisdiction = Some(obj(vec![
            ("orderId", s("cross-1")),
            (
                "makerEntityId",
                s("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
            ),
            (
                "hubEntityId",
                s("0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"),
            ),
            (
                "source",
                obj(vec![
                    (
                        "jurisdiction",
                        s("stack:1:0x1111111111111111111111111111111111111111"),
                    ),
                    (
                        "entityId",
                        s("0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"),
                    ),
                    (
                        "counterpartyEntityId",
                        s("0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"),
                    ),
                    ("tokenId", n(2)),
                    ("amount", CanonicalValue::BigInt(offer.give_amount.clone())),
                ]),
            ),
            (
                "target",
                obj(vec![
                    (
                        "jurisdiction",
                        s("stack:2:0x2222222222222222222222222222222222222222"),
                    ),
                    (
                        "entityId",
                        s("0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3"),
                    ),
                    (
                        "counterpartyEntityId",
                        s("0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4"),
                    ),
                    ("tokenId", n(1)),
                    ("amount", CanonicalValue::BigInt(offer.want_amount.clone())),
                ]),
            ),
            (
                "sourceDisputeConfig",
                obj(vec![
                    ("leftResponseSeconds", n(3_600)),
                    ("rightResponseSeconds", n(86_400)),
                ]),
            ),
            (
                "targetDisputeConfig",
                obj(vec![
                    ("leftResponseSeconds", n(3_600)),
                    ("rightResponseSeconds", n(86_400)),
                ]),
            ),
            ("status", s("resting")),
            ("createdAt", n(1_000)),
            ("updatedAt", n(1_000)),
            ("expiresAt", n(61_000)),
            ("sourceSignerId", s("source-user-signer")),
            ("sourceHubSignerId", s("source-hub-signer")),
            ("targetHubSignerId", s("target-hub-signer")),
            ("targetSignerId", s("target-user-signer")),
            (
                "sourcePull",
                obj(vec![("pullId", s("source-pull")), ("deadline", n(3_661))]),
            ),
            (
                "targetPull",
                obj(vec![("pullId", s("target-pull")), ("deadline", n(7_261))]),
            ),
        ]));
        let materialized = materialize_committed(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            &offer,
        )
        .expect("materialize");
        let key = (
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".to_string(),
            "cross-1".to_string(),
        );
        let offers = BTreeMap::from([(key.clone(), offer.clone())]);
        let order = BookOrder {
            order_id: materialized.order_id.clone(),
            owner_id: materialized.owner_id.clone(),
            side: materialized.side,
            price_ticks: offer.price_ticks.clone(),
            qty_lots: materialized.qty_lots.clone(),
            seq: 1,
            page_sequence: 0,
            page_slot: 0,
        };
        assert_eq!(
            classify_maker(
                &offers,
                &BTreeSet::new(),
                &MakerOverrides::new(),
                60_999,
                &order
            )
            .unwrap(),
            MakerDisposition::Eligible
        );
        assert_eq!(
            classify_maker(
                &offers,
                &BTreeSet::new(),
                &MakerOverrides::new(),
                61_000,
                &order
            )
            .unwrap(),
            MakerDisposition::Cancel
        );

        let mut state = OrderbookState::empty(20_000);
        let mut debits = super::super::OrderbookDebits::default();
        debits.pending.insert((
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".to_string(),
            offer.want_token_id,
        ));
        let deltas = [upsert(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            &offer,
        )];
        let pending_capacity = test_capacity(&state, &deltas);
        let mut prepared = prepare_orderbook_outputs(
            &mut state,
            &deltas,
            &DeterministicContext::hlt_default(),
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            None,
            None,
            &pending_capacity,
            &debits,
            1_000,
        )
        .expect("prepare pending cross-j");
        assert!(prepared.take_jobs()[0].overrides.is_empty());

        debits.inactive.insert(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2".to_string(),
        );
        let inactive_capacity = test_capacity(&state, &deltas);
        let mut prepared_inactive = prepare_orderbook_outputs(
            &mut state,
            &deltas,
            &DeterministicContext::hlt_default(),
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            None,
            None,
            &inactive_capacity,
            &debits,
            1_000,
        )
        .expect("prepare inactive cross-j");
        assert_eq!(
            prepared_inactive.take_jobs()[0].overrides.get(&key),
            Some(&MakerDisposition::Cancel)
        );
    }
}
