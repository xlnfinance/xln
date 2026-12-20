use num_bigint::BigInt;

use crate::EntityKernelError;

use super::math::exact_quote_lot_multiple;
use super::page::{BookPricePageEntry, BookPricePageLocation, page_tree_mut};
use super::{BookOrder, BookState, PairDimensions, Side};

const PRIME: u64 = 0x0100_0001;
const EVENT_MASK: u64 = 0x1f_ffff_ffff_ffff;
const MAX_QTY_LOTS_POWER: u32 = 24;
/// Reject reason of a GTC remainder that cannot rest because the book is full.
pub(crate) const BOOK_FULL_REJECT: &str = "book-full";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MakerDisposition {
    Eligible,
    Suspended,
    // Inactive Account. Skip in quote selection, prune only on an actual match scan.
    Cancel,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum BookEvent {
    Ack,
    Reject {
        reason: &'static str,
        blocking_order_id: Option<String>,
    },
    Trade {
        price: BigInt,
        qty: BigInt,
        maker_order_id: String,
        taker_order_id: String,
        maker_qty_before: BigInt,
        taker_qty_total: BigInt,
    },
    Reduced,
    CapacityCanceled {
        order_id: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MatchAdmission {
    Fill,
    CancelMaker,
    CancelTaker,
}
pub(crate) type AdmitMatch<'a> = dyn FnMut(
        &BookOrder,
        &AddOrder,
        &BigInt,
        &BigInt,
        bool,
    ) -> Result<MatchAdmission, EntityKernelError>
    + 'a;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AddOrder {
    pub order_id: String,
    pub owner_id: String,
    pub side: Side,
    pub price_ticks: BigInt,
    pub qty_lots: BigInt,
    /// TS `TIF`: 0 = GTC (rest the remainder), 1 = IOC (drop it), 2 = FOK.
    pub time_in_force: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct MatchResult {
    remaining: BigInt,
    blocking_order_id: Option<String>,
    capacity_cancels: Vec<(BookOrder, BigInt, BigInt)>,
}

fn low_u32(value: &BigInt) -> u32 {
    value.to_u32_digits().1.first().copied().unwrap_or(0)
}

fn bump_hash(state: &mut BookState, tag: u32, a: &BigInt, b: &BigInt) {
    let tag_bits = tag.wrapping_mul(2_654_435_761);
    let mixed = tag_bits ^ low_u32(a) ^ low_u32(b).wrapping_shl(7);
    let signed = i64::from(mixed as i32);
    let next = &state.event_hash * BigInt::from(PRIME) + BigInt::from(signed);
    state.event_hash = next & BigInt::from(EVENT_MASK);
}

pub(crate) fn record_accepted_usd_ask_price(
    state: &mut BookState,
    price_ticks: &BigInt,
) -> Result<(), EntityKernelError> {
    if price_ticks <= &BigInt::from(0) {
        return Err(EntityKernelError::orderbook("BOOK_USD_ASK_PRICE_INVALID"));
    }
    if state.last_accepted_usd_ask_price_ticks == *price_ticks {
        return Ok(());
    }
    state.last_accepted_usd_ask_price_ticks = price_ticks.clone();
    bump_hash(state, 4, price_ticks, &BigInt::from(0));
    Ok(())
}

fn max_qty_lots() -> BigInt {
    BigInt::from(10_u8).pow(MAX_QTY_LOTS_POWER)
}

fn crosses(side: Side, taker: &BigInt, maker: &BigInt) -> bool {
    match side {
        Side::Bid => maker <= taker,
        Side::Ask => maker >= taker,
    }
}

fn index_order(state: &mut BookState, order: &BookOrder) {
    match order.side {
        Side::Bid => {
            let key = (std::cmp::Reverse(order.price_ticks.clone()), order.seq);
            if let Some(cache) = &mut state.matcher_cache {
                cache
                    .dispositions
                    .insert(order.order_id.clone(), MakerDisposition::Eligible);
                cache
                    .eligible_bids
                    .insert(key.clone(), order.order_id.clone());
            }
            state.bids.insert(key, order.order_id.clone());
        }
        Side::Ask => {
            let key = (order.price_ticks.clone(), order.seq);
            if let Some(cache) = &mut state.matcher_cache {
                cache
                    .dispositions
                    .insert(order.order_id.clone(), MakerDisposition::Eligible);
                cache
                    .eligible_asks
                    .insert(key.clone(), order.order_id.clone());
            }
            state.asks.insert(key, order.order_id.clone());
        }
    }
}

fn unindex_order(state: &mut BookState, order: &BookOrder) {
    match order.side {
        Side::Bid => {
            let key = (std::cmp::Reverse(order.price_ticks.clone()), order.seq);
            if let Some(cache) = &mut state.matcher_cache {
                cache.eligible_bids.remove(&key);
                cache.dispositions.remove(&order.order_id);
            }
            state.bids.remove(&key);
        }
        Side::Ask => {
            let key = (order.price_ticks.clone(), order.seq);
            if let Some(cache) = &mut state.matcher_cache {
                cache.eligible_asks.remove(&key);
                cache.dispositions.remove(&order.order_id);
            }
            state.asks.remove(&key);
        }
    }
}

pub(crate) fn set_cached_disposition(
    state: &mut BookState,
    order_id: &str,
    disposition: MakerDisposition,
) {
    let (Some(order), Some(cache)) = (state.orders.get(order_id), state.matcher_cache.as_mut())
    else {
        return;
    };
    cache.dispositions.insert(order_id.to_string(), disposition);
    match order.side {
        Side::Bid => {
            let key = (std::cmp::Reverse(order.price_ticks.clone()), order.seq);
            if disposition == MakerDisposition::Suspended {
                cache.eligible_bids.remove(&key);
            } else {
                cache.eligible_bids.insert(key, order.order_id.clone());
            }
        }
        Side::Ask => {
            let key = (order.price_ticks.clone(), order.seq);
            if disposition == MakerDisposition::Suspended {
                cache.eligible_asks.remove(&key);
            } else {
                cache.eligible_asks.insert(key, order.order_id.clone());
            }
        }
    }
}

pub(crate) fn add_resting(state: &mut BookState, input: AddOrder) -> Result<(), EntityKernelError> {
    if state.orders.len() >= state.max_orders {
        return Err(EntityKernelError::orderbook("ORDERBOOK_CAPACITY"));
    }
    let next_seq = state
        .next_seq
        .checked_add(1)
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_SEQUENCE_OVERFLOW"))?;
    let (location, relocated) =
        page_tree_mut(&mut state.bid_pages, &mut state.ask_pages, input.side).append(
            &input.price_ticks,
            BookPricePageEntry {
                order_id: input.order_id.clone(),
                owner_id: input.owner_id.clone(),
                qty_lots: input.qty_lots.clone(),
                seq: state.next_seq,
            },
        )?;
    for (order_id, new_slot) in relocated {
        if let Some(existing) = state.orders.get_mut(&order_id) {
            existing.page_slot = new_slot;
        }
    }
    let order = BookOrder {
        order_id: input.order_id,
        owner_id: input.owner_id,
        side: input.side,
        price_ticks: input.price_ticks,
        qty_lots: input.qty_lots,
        seq: state.next_seq,
        page_sequence: location.sequence,
        page_slot: location.slot,
    };
    state.next_seq = next_seq;
    index_order(state, &order);
    bump_hash(state, 1, &order.price_ticks, &order.qty_lots);
    state.orders.insert(order.order_id.clone(), order);
    Ok(())
}

pub(crate) fn remove_order(
    state: &mut BookState,
    order_id: &str,
) -> Result<Option<BookOrder>, EntityKernelError> {
    let Some(order) = state.orders.get(order_id).cloned() else {
        return Ok(None);
    };
    page_tree_mut(&mut state.bid_pages, &mut state.ask_pages, order.side).remove(
        &order.price_ticks,
        BookPricePageLocation {
            sequence: order.page_sequence,
            slot: order.page_slot,
        },
        order_id,
    )?;
    state.orders.remove(order_id);
    unindex_order(state, &order);
    Ok(Some(order))
}

pub(crate) fn cancel_order(
    state: &mut BookState,
    order_id: &str,
) -> Result<bool, EntityKernelError> {
    let Some(order) = remove_order(state, order_id)? else {
        return Ok(false);
    };
    bump_hash(state, 5, &order.price_ticks, &BigInt::from(0));
    Ok(true)
}

enum MakerStep {
    SelfTrade(BookOrder),
    Execute(BookOrder, BigInt, BigInt),
}

fn next_indexed_maker<'a, F, I>(
    state: &BookState,
    taker: &AddOrder,
    order_ids: I,
    visit: &mut F,
) -> Result<Option<MakerStep>, EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<Option<MakerStep>, EntityKernelError>,
    I: Iterator<Item = &'a String>,
{
    for order_id in order_ids {
        let order = state
            .orders
            .get(order_id)
            .ok_or_else(|| EntityKernelError::orderbook("BOOK_ORDER_INDEX_MISSING"))?;
        if !crosses(taker.side, &taker.price_ticks, &order.price_ticks) {
            break;
        }
        if let Some(step) = visit(order)? {
            return Ok(Some(step));
        }
    }
    Ok(None)
}

fn next_indexed_maker_cached<'a, F, I>(
    state: &BookState,
    taker: &AddOrder,
    order_ids: I,
    dispositions: &std::collections::HashMap<String, MakerDisposition>,
    visit: &mut F,
) -> Result<Option<MakerStep>, EntityKernelError>
where
    F: FnMut(&BookOrder, MakerDisposition) -> Result<Option<MakerStep>, EntityKernelError>,
    I: Iterator<Item = &'a String>,
{
    for order_id in order_ids {
        let order = state
            .orders
            .get(order_id)
            .ok_or_else(|| EntityKernelError::orderbook("BOOK_ORDER_INDEX_MISSING"))?;
        if !crosses(taker.side, &taker.price_ticks, &order.price_ticks) {
            break;
        }
        let disp = dispositions
            .get(&order.order_id)
            .copied()
            .ok_or_else(|| EntityKernelError::orderbook("BOOK_MATCHER_CACHE_MISSING"))?;
        if let Some(step) = visit(order, disp)? {
            return Ok(Some(step));
        }
    }
    Ok(None)
}

fn execution_qty(candidate: &BigInt, multiple: &BigInt) -> BigInt {
    candidate / multiple * multiple
}

fn apply_fill(
    state: &mut BookState,
    maker: &BookOrder,
    taker: &AddOrder,
    remaining: &BigInt,
    fill: &BigInt,
    execution_price: &BigInt,
    events: &mut Vec<BookEvent>,
) -> Result<(), EntityKernelError> {
    state.trade_count = state
        .trade_count
        .checked_add(1)
        .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_TRADE_COUNT_OVERFLOW"))?;
    state.trade_qty_sum += fill;
    state.last_trade_price_ticks = execution_price.clone();
    bump_hash(state, 3, execution_price, fill);
    events.push(BookEvent::Trade {
        price: execution_price.clone(),
        qty: fill.clone(),
        maker_order_id: maker.order_id.clone(),
        taker_order_id: taker.order_id.clone(),
        maker_qty_before: maker.qty_lots.clone(),
        taker_qty_total: taker.qty_lots.clone(),
    });
    if fill == &maker.qty_lots {
        remove_order(state, &maker.order_id)?;
    } else {
        let next = &maker.qty_lots - fill;
        page_tree_mut(&mut state.bid_pages, &mut state.ask_pages, maker.side).reduce(
            &maker.price_ticks,
            BookPricePageLocation {
                sequence: maker.page_sequence,
                slot: maker.page_slot,
            },
            &maker.order_id,
            &next,
        )?;
        if let Some(stored) = state.orders.get_mut(&maker.order_id) {
            stored.qty_lots = next;
        }
        events.push(BookEvent::Reduced);
    }
    let _ = remaining;
    Ok(())
}

fn match_order<F, P>(
    state: &mut BookState,
    taker: &AddOrder,
    dimensions: PairDimensions,
    classify: &mut F,
    execution_price: &mut P,
    events: &mut Vec<BookEvent>,
    admission: &mut Option<&mut AdmitMatch<'_>>,
) -> Result<MatchResult, EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<MakerDisposition, EntityKernelError>,
    P: FnMut(&BookOrder, &AddOrder) -> BigInt,
{
    let mut remaining = taker.qty_lots.clone();
    let mut capacity_cancels = Vec::new();
    let mut inactive = Vec::new();
    while remaining > BigInt::from(0) {
        let mut step_for = |maker: &BookOrder, disposition: MakerDisposition| {
            match disposition {
                MakerDisposition::Suspended => return Ok(None),
                MakerDisposition::Cancel => {
                    inactive.push(maker.order_id.clone());
                    return Ok(None);
                }
                MakerDisposition::Eligible => {}
            }
            if maker.owner_id == taker.owner_id && state.stp_policy == 1 {
                return Ok(Some(MakerStep::SelfTrade(maker.clone())));
            }
            let candidate = maker.qty_lots.clone().min(remaining.clone());
            let price = execution_price(maker, taker);
            let multiple = exact_quote_lot_multiple(dimensions, &price)?;
            let fill = execution_qty(&candidate, &multiple);
            if fill <= BigInt::from(0) {
                return Ok(None);
            }
            Ok(Some(MakerStep::Execute(maker.clone(), price, fill)))
        };
        let step = match (taker.side, &state.matcher_cache) {
            (Side::Ask, Some(cache)) => next_indexed_maker_cached(
                state,
                taker,
                cache.eligible_bids.values(),
                &cache.dispositions,
                &mut step_for,
            ),
            (Side::Bid, Some(cache)) => next_indexed_maker_cached(
                state,
                taker,
                cache.eligible_asks.values(),
                &cache.dispositions,
                &mut step_for,
            ),
            (Side::Ask, None) => {
                next_indexed_maker(state, taker, state.bids.values(), &mut |maker| {
                    let disp = classify(maker)?;
                    step_for(maker, disp)
                })
            }
            (Side::Bid, None) => {
                next_indexed_maker(state, taker, state.asks.values(), &mut |maker| {
                    let disp = classify(maker)?;
                    step_for(maker, disp)
                })
            }
        }?;
        // Only a resumed taker already rests in the book. TS drops its whole
        // overlay if the scan produces no event. Stage just the silent removals
        // and publish them in price-time order before the next event.
        if step.is_none()
            && events.is_empty()
            && !inactive.is_empty()
            && state.orders.contains_key(&taker.order_id)
        {
            break;
        }
        for id in inactive.drain(..) {
            cancel_order(state, &id)?;
        }
        let (maker, price, fill) = match step {
            None => break,
            Some(MakerStep::SelfTrade(maker)) => {
                events.push(BookEvent::Reject {
                    reason: "STP cancel taker",
                    blocking_order_id: Some(maker.order_id.clone()),
                });
                return Ok(MatchResult {
                    remaining,
                    blocking_order_id: Some(maker.order_id),
                    capacity_cancels,
                });
            }
            Some(MakerStep::Execute(maker, price, fill)) => (maker, price, fill),
        };
        let verdict = match admission.as_deref_mut() {
            Some(admit) => admit(&maker, taker, &price, &fill, true)?,
            None => MatchAdmission::Fill,
        };
        match verdict {
            MatchAdmission::CancelMaker => {
                capacity_cancels.push((maker.clone(), price, fill));
                cancel_order(state, &maker.order_id)?;
                events.push(BookEvent::CapacityCanceled {
                    order_id: maker.order_id,
                });
                continue;
            }
            MatchAdmission::CancelTaker => {
                events.push(BookEvent::Reject {
                    reason: "counterparty-capacity",
                    blocking_order_id: None,
                });
                return Ok(MatchResult {
                    remaining,
                    blocking_order_id: Some(maker.order_id),
                    capacity_cancels,
                });
            }
            MatchAdmission::Fill => {}
        }
        apply_fill(state, &maker, taker, &remaining, &fill, &price, events)?;
        remaining -= &fill;
        if fill < maker.qty_lots {
            break;
        }
    }
    Ok(MatchResult {
        remaining,
        blocking_order_id: None,
        capacity_cancels,
    })
}

pub(crate) fn apply_gtc<F>(
    state: &mut BookState,
    input: AddOrder,
    dimensions: PairDimensions,
    classify: F,
    admission: Option<&mut AdmitMatch<'_>>,
) -> Result<Vec<BookEvent>, EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<MakerDisposition, EntityKernelError>,
{
    apply_gtc_with_execution_price(
        state,
        input,
        dimensions,
        classify,
        |maker, _| maker.price_ticks.clone(),
        admission,
    )
}

pub(crate) fn apply_gtc_with_execution_price<F, P>(
    state: &mut BookState,
    input: AddOrder,
    dimensions: PairDimensions,
    mut classify: F,
    mut execution_price: P,
    mut admission: Option<&mut AdmitMatch<'_>>,
) -> Result<Vec<BookEvent>, EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<MakerDisposition, EntityKernelError>,
    P: FnMut(&BookOrder, &AddOrder) -> BigInt,
{
    if input.qty_lots <= BigInt::from(0) || input.qty_lots > max_qty_lots() {
        return Ok(vec![BookEvent::Reject {
            reason: "qty out of range",
            blocking_order_id: None,
        }]);
    }
    if input.price_ticks <= BigInt::from(0) || state.orders.contains_key(&input.order_id) {
        return Err(EntityKernelError::orderbook("BOOK_ADD_INVALID"));
    }
    // The Entity transition owns this book value and drops it on any error.
    // A second transactional clone here would make a sweep O(orders * offers);
    // only FOK keeps one, because a partial FOK match must leave no trace (TS
    // `forkBookState`). A GTC order on a full book keeps one too: TS discards
    // its fills when the remainder cannot rest. Matching only removes orders,
    // so a book that is not full on entry cannot be full after matching.
    let fok_snapshot = (input.time_in_force == 2).then(|| state.clone());
    let full_book_snapshot =
        (input.time_in_force == 0 && state.orders.len() >= state.max_orders).then(|| state.clone());
    let sequence_exhausted = if input.time_in_force == 0 {
        match input.side {
            Side::Bid => state.bid_pages.sequence_exhausted(&input.price_ticks)?,
            Side::Ask => state.ask_pages.sequence_exhausted(&input.price_ticks)?,
        }
    } else {
        false
    };
    let page_snapshot = sequence_exhausted.then(|| state.clone());
    let mut events = Vec::new();
    let matched = match_order(
        state,
        &input,
        dimensions,
        &mut classify,
        &mut execution_price,
        &mut events,
        &mut admission,
    )?;
    if let Some(snapshot) = fok_snapshot
        && matched.remaining > BigInt::from(0)
    {
        *state = snapshot;
        let mut cancels = Vec::new();
        // No tentative fill or reservation survives FOK failure. Revalidate
        // each exact canceled leg against pre-command capacity: a prior fill
        // on the same Account cannot authorize canceling an otherwise funded row.
        for (maker, price, qty) in matched.capacity_cancels {
            let verdict = match admission.as_deref_mut() {
                Some(admit) => admit(&maker, &input, &price, &qty, false)?,
                None => MatchAdmission::Fill,
            };
            if verdict == MatchAdmission::CancelMaker {
                cancel_order(state, &maker.order_id)?;
                cancels.push(BookEvent::CapacityCanceled {
                    order_id: maker.order_id,
                });
            }
        }
        cancels.push(BookEvent::Reject {
            reason: "FOK cannot fill entirely",
            blocking_order_id: None,
        });
        return Ok(cancels);
    }
    if matched.remaining > BigInt::from(0)
        && matched.blocking_order_id.is_none()
        && input.time_in_force == 0
    {
        let multiple = exact_quote_lot_multiple(dimensions, &input.price_ticks)?;
        let resting = execution_qty(&matched.remaining, &multiple);
        if resting > BigInt::from(0) {
            // TS `OrderbookCapacityError`: a full book is a per-offer outcome
            // (book-full cancel of this offer), never a Runtime halt. Checked
            // only when a quantized remainder would actually rest.
            if state.orders.len() >= state.max_orders {
                *state = full_book_snapshot.ok_or_else(|| {
                    EntityKernelError::orderbook("ORDERBOOK_CAPACITY_SNAPSHOT_MISSING")
                })?;
                return Ok(vec![BookEvent::Reject {
                    reason: BOOK_FULL_REJECT,
                    blocking_order_id: None,
                }]);
            }
            let added = add_resting(
                state,
                AddOrder {
                    qty_lots: resting,
                    ..input
                },
            );
            match added {
                Err(EntityKernelError::SwapRejected {
                    code: "BOOK_PAGE_SEQUENCE_EXHAUSTED",
                }) => {
                    *state = page_snapshot.ok_or_else(|| {
                        EntityKernelError::orderbook("BOOK_PAGE_SNAPSHOT_MISSING")
                    })?;
                    return Ok(vec![BookEvent::Reject {
                        reason: "BOOK_PAGE_SEQUENCE_EXHAUSTED",
                        blocking_order_id: None,
                    }]);
                }
                result => result?,
            }
            events.push(BookEvent::Ack);
        } else if matched.remaining == input.qty_lots
            && !events
                .iter()
                .any(|event| matches!(event, BookEvent::Reject { .. }))
        {
            events.push(BookEvent::Reject {
                reason: "no fill",
                blocking_order_id: None,
            });
        }
    // Maker cancellations cannot release the unfilled IOC taker hold.
    } else if matched.remaining == input.qty_lots
        && !events
            .iter()
            .any(|event| matches!(event, BookEvent::Reject { .. }))
    {
        events.push(BookEvent::Reject {
            reason: "no fill",
            blocking_order_id: None,
        });
    }
    Ok(events)
}

/// First order in price-time priority whose verdict is `Eligible` (TS
/// `findBestOrder` with a maker classifier).
fn best_eligible_order<'a, F, I>(
    state: &BookState,
    order_ids: I,
    classify: &mut F,
) -> Result<Option<BookOrder>, EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<MakerDisposition, EntityKernelError>,
    I: Iterator<Item = &'a String>,
{
    for order_id in order_ids {
        let order = state
            .orders
            .get(order_id)
            .ok_or_else(|| EntityKernelError::orderbook("BOOK_ORDER_INDEX_MISSING"))?;
        if classify(order)? == MakerDisposition::Eligible {
            return Ok(Some(order.clone()));
        }
    }
    Ok(None)
}

pub(crate) fn best_eligible_top<F>(
    state: &BookState,
    classify: &mut F,
) -> Result<(Option<BookOrder>, Option<BookOrder>), EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<MakerDisposition, EntityKernelError>,
{
    if let Some(cache) = &state.matcher_cache {
        Ok((
            best_eligible_order(state, cache.eligible_bids.values(), &mut |order| {
                cache
                    .dispositions
                    .get(&order.order_id)
                    .copied()
                    .ok_or_else(|| EntityKernelError::orderbook("BOOK_MATCHER_CACHE_MISSING"))
            })?,
            best_eligible_order(state, cache.eligible_asks.values(), &mut |order| {
                cache
                    .dispositions
                    .get(&order.order_id)
                    .copied()
                    .ok_or_else(|| EntityKernelError::orderbook("BOOK_MATCHER_CACHE_MISSING"))
            })?,
        ))
    } else {
        Ok((
            best_eligible_order(state, state.bids.values(), classify)?,
            best_eligible_order(state, state.asks.values(), classify)?,
        ))
    }
}

/// TS `resumeCrossedBook`: only the best *eligible* bid and ask decide whether
/// the book is still crossed, and the newer of the two is the taker. A
/// suspended order already has a queued resolve; picking it from the raw top
/// of book traded it again and halted on a second resolve for the same offer.
fn crossed_taker<F>(
    state: &BookState,
    classify: &mut F,
) -> Result<Option<BookOrder>, EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<MakerDisposition, EntityKernelError>,
{
    let (bid, ask) = best_eligible_top(state, classify)?;
    let (Some(bid), Some(ask)) = (bid, ask) else {
        return Ok(None);
    };
    if bid.price_ticks < ask.price_ticks {
        return Ok(None);
    }
    Ok(Some(if bid.seq > ask.seq { bid } else { ask }))
}

pub(crate) fn resume_crossed<F>(
    state: &mut BookState,
    dimensions: PairDimensions,
    mut classify: F,
    mut admission: Option<&mut AdmitMatch<'_>>,
) -> Result<Option<(String, Vec<BookEvent>)>, EntityKernelError>
where
    F: FnMut(&BookOrder) -> Result<MakerDisposition, EntityKernelError>,
{
    let Some(taker_order) = crossed_taker(state, &mut classify)? else {
        return Ok(None);
    };
    let taker = AddOrder {
        order_id: taker_order.order_id.clone(),
        owner_id: taker_order.owner_id.clone(),
        side: taker_order.side,
        price_ticks: taker_order.price_ticks.clone(),
        qty_lots: taker_order.qty_lots.clone(),
        time_in_force: 0,
    };
    let mut events = Vec::new();
    let matched = match_order(
        state,
        &taker,
        dimensions,
        &mut classify,
        &mut |maker: &BookOrder, _taker: &AddOrder| maker.price_ticks.clone(),
        &mut events,
        &mut admission,
    )?;
    // TS `resumeCrossedBook`: a self-trade-blocked resting taker leaves the
    // book as a cancel and folds tag 5 into the event hash; a fully filled
    // taker leaves silently. Removing both silently forked the book root.
    if matched.blocking_order_id.is_some() {
        cancel_order(state, &taker.order_id)?;
    } else if matched.remaining == BigInt::from(0) {
        remove_order(state, &taker.order_id)?;
    } else if matched.remaining < taker.qty_lots {
        // Rest only exact lots at the taker's own price, just like new admission.
        let multiple = exact_quote_lot_multiple(dimensions, &taker.price_ticks)?;
        let resting = execution_qty(&matched.remaining, &multiple);
        if resting == BigInt::from(0) {
            remove_order(state, &taker.order_id)?;
        } else {
            page_tree_mut(&mut state.bid_pages, &mut state.ask_pages, taker_order.side).reduce(
                &taker_order.price_ticks,
                BookPricePageLocation {
                    sequence: taker_order.page_sequence,
                    slot: taker_order.page_slot,
                },
                &taker_order.order_id,
                &resting,
            )?;
            if let Some(stored) = state.orders.get_mut(&taker.order_id) {
                stored.qty_lots = resting;
            }
        }
    }
    Ok((!events.is_empty()).then_some((taker.order_id, events)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order(order_id: &str, owner_id: &str, side: Side) -> AddOrder {
        AddOrder {
            order_id: order_id.to_string(),
            owner_id: owner_id.to_string(),
            side,
            price_ticks: BigInt::from(25_000_000),
            qty_lots: BigInt::from(1),
            time_in_force: 0,
        }
    }

    fn dimensions() -> PairDimensions {
        PairDimensions {
            base_token_decimals: 6,
            quote_token_decimals: 18,
        }
    }

    fn rounding_order(id: &str, side: Side, price: u32, qty: u32) -> AddOrder {
        AddOrder {
            order_id: id.into(),
            owner_id: id.into(),
            side,
            price_ticks: price.into(),
            qty_lots: qty.into(),
            time_in_force: 0,
        }
    }

    #[test]
    fn resumed_taker_rounds_remainder_to_its_own_price_lot() {
        let dims = PairDimensions {
            base_token_decimals: 6,
            quote_token_decimals: 6,
        };
        for qty in [2, 4] {
            let mut book = BookState::empty(16, 1);
            apply_gtc(
                &mut book,
                rounding_order("ask", Side::Ask, 10000, 1),
                dims,
                |_| Ok(MakerDisposition::Eligible),
                None,
            )
            .unwrap();
            apply_gtc(
                &mut book,
                rounding_order("bid", Side::Bid, 15000, qty),
                dims,
                |_| Ok(MakerDisposition::Suspended),
                None,
            )
            .unwrap();
            assert!(
                resume_crossed(&mut book, dims, |_| Ok(MakerDisposition::Eligible), None)
                    .unwrap()
                    .is_some()
            );
            assert_eq!(
                book.orders
                    .get("bid")
                    .map(|order| order.qty_lots.clone())
                    .unwrap_or_default(),
                BigInt::from(qty - 2)
            );
        }
    }

    #[test]
    fn zero_fill_skips_to_executable_price_level() {
        let dims = PairDimensions {
            base_token_decimals: 6,
            quote_token_decimals: 6,
        };
        let mut book = BookState::empty(16, 1);
        for order in [
            rounding_order("dust-price", Side::Ask, 15000, 2),
            rounding_order("exact-price", Side::Ask, 20000, 1),
        ] {
            apply_gtc(
                &mut book,
                order,
                dims,
                |_| Ok(MakerDisposition::Eligible),
                None,
            )
            .unwrap();
        }
        let events = apply_gtc(
            &mut book,
            rounding_order("bid", Side::Bid, 20000, 1),
            dims,
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .unwrap();
        assert!(events.iter().any(|event| matches!(event, BookEvent::Trade { maker_order_id, .. } if maker_order_id == "exact-price")));
        assert!(!book.orders.contains_key("bid"));
        assert_eq!(book.orders["dust-price"].qty_lots, BigInt::from(2));
    }

    #[test]
    fn exhausted_pages_reject_and_roll_back_tentative_fills() {
        use super::super::page::{
            BookPricePageEntrySnapshot, BookPricePageSnapshot, BookPricePageTree,
        };
        let mut state = BookState::empty(100, 1);
        let price = BigInt::from(25_000_000);
        let slots = (0..16)
            .map(|index| {
                Some(BookPricePageEntrySnapshot {
                    order_id: format!("pinned-{index}"),
                    owner_id: "pinned".into(),
                    qty_lots: 1.into(),
                    seq: index + 1,
                })
            })
            .collect();
        let snapshot = BookPricePageSnapshot {
            price_ticks: price,
            page_sequence: u16::MAX,
            head_slot: 0,
            next_slot: 16,
            live_count: 16,
            total_qty_lots: 16.into(),
            slots,
        };
        let (pages, orders) = BookPricePageTree::restore(Side::Bid, &[snapshot]).expect("pages");
        state.bid_pages = pages;
        for order in orders {
            index_order(&mut state, &order);
            state.orders.insert(order.order_id.clone(), order);
        }
        state.next_seq = 17;
        add_resting(&mut state, order("ask", "seller", Side::Ask)).expect("ask");
        let before = state.clone();
        let mut taker = order("overflow", "buyer", Side::Bid);
        taker.qty_lots = 2.into();
        let events = apply_gtc(
            &mut state,
            taker,
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("typed reject");
        assert_eq!(
            events,
            vec![BookEvent::Reject {
                reason: "BOOK_PAGE_SEQUENCE_EXHAUSTED",
                blocking_order_id: None
            }]
        );
        assert_eq!(state, before);
    }

    #[test]
    fn stp_policy_zero_matches_typescript_and_allows_self_trade() {
        let mut state = BookState::empty(16, 1);
        state.stp_policy = 0;
        apply_gtc(
            &mut state,
            order("maker", "same-owner", Side::Ask),
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("maker accepted");

        let events = apply_gtc(
            &mut state,
            order("taker", "same-owner", Side::Bid),
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("self trade allowed");

        assert!(
            events
                .iter()
                .any(|event| matches!(event, BookEvent::Trade { .. }))
        );
        assert_eq!(state.trade_count, 1);
    }

    #[test]
    fn stp_policy_one_cancels_self_crossing_taker() {
        let mut state = BookState::empty(16, 1);
        apply_gtc(
            &mut state,
            order("maker", "same-owner", Side::Ask),
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("maker accepted");

        let events = apply_gtc(
            &mut state,
            order("taker", "same-owner", Side::Bid),
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("self trade rejected");

        assert!(events.iter().any(|event| matches!(
            event,
            BookEvent::Reject {
                reason: "STP cancel taker",
                ..
            }
        )));
        assert_eq!(state.trade_count, 0);
    }
    #[test]
    fn ioc_taker_fills_and_drops_the_remainder() {
        let mut state = BookState::empty(16, 0);
        apply_gtc(
            &mut state,
            order("maker", "m", Side::Ask),
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("maker accepted");
        let events = apply_gtc(
            &mut state,
            AddOrder {
                qty_lots: BigInt::from(3),
                time_in_force: 1,
                ..order("taker", "t", Side::Bid)
            },
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("ioc applied");
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, BookEvent::Trade { .. }))
                .count(),
            1
        );
        assert!(!events.iter().any(|event| matches!(event, BookEvent::Ack)));
        assert!(!state.orders.contains_key("taker"));
        assert_eq!(state.trade_count, 1);
    }

    #[test]
    fn fok_taker_that_cannot_fill_entirely_leaves_the_book_untouched() {
        let mut state = BookState::empty(16, 0);
        apply_gtc(
            &mut state,
            order("maker", "m", Side::Ask),
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("maker accepted");
        let before = state.clone();
        let events = apply_gtc(
            &mut state,
            AddOrder {
                qty_lots: BigInt::from(3),
                time_in_force: 2,
                ..order("taker", "t", Side::Bid)
            },
            dimensions(),
            |_| Ok(MakerDisposition::Eligible),
            None,
        )
        .expect("fok applied");
        assert!(matches!(
            events.as_slice(),
            [BookEvent::Reject {
                reason: "FOK cannot fill entirely",
                ..
            }]
        ));
        assert_eq!(state, before);
    }
}
