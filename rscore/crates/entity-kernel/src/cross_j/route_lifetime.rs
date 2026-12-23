//! How long an Entity keeps a cross-market route. Parity target:
//! core/entity/tx/handlers/cross-j/route-lifetime.ts and core/extensions/cross-j/deadlines.ts.

use xln_rscore_engine::cross_j_route::{ROUTE_RECHECK_MS, opening_end_ms};
use xln_rscore_protocol::CanonicalValue;

use super::{collection, field, invalid, nested_text, normalized, text};
use crate::local_financial::LocalAccountFinancialView;
use crate::scheduler::{ScheduledHook, ScheduledHookKind, schedule_hook};
use crate::{EntityKernelError, EntityStateSlice, EntityTxKind};

type AccountViews = std::collections::BTreeMap<String, LocalAccountFinancialView>;

const KIND: EntityTxKind = EntityTxKind::OrderbookSweepCrossJurisdiction;
fn order_id(route: &CanonicalValue) -> Result<&str, EntityKernelError> {
    text(route, "orderId").ok_or_else(|| invalid(KIND, "ORDER_ID_MISSING"))
}

/// One wake per stored route: once it can open no more and nothing names it, it is forgotten. The wake never closes an
/// order. Only the user's cancel through the Hub, or a dispute, does that (see core/extensions/cross-j/deadlines.ts).
pub(super) fn arm(
    state: &mut EntityStateSlice,
    route: &CanonicalValue,
) -> Result<(), EntityKernelError> {
    let now = state.timestamp;
    let end = opening_end_ms(route).ok_or_else(|| invalid(KIND, "CREATED_AT_INVALID"))?;
    let trigger_at = if now < end {
        end
    } else {
        now.saturating_add(ROUTE_RECHECK_MS)
    };
    let order_id = order_id(route)?;
    let crontab = state
        .crontab
        .as_mut()
        .ok_or_else(|| invalid(KIND, format!("CROSS_J_ROUTE_CRONTAB_MISSING:{order_id}")))?;
    schedule_hook(
        crontab,
        ScheduledHook {
            id: format!("cross-j-route:{order_id}"),
            trigger_at,
            kind: ScheduledHookKind::CrossJOrderbookSweep {
                order_id: order_id.into(),
            },
        },
    )
}

pub(super) fn store(
    state: &mut EntityStateSlice,
    route: CanonicalValue,
) -> Result<(), EntityKernelError> {
    let order_id = order_id(&route)?.to_string();
    let stored = collection(&mut state.cross_jurisdiction_swaps).insert(order_id, route.clone())?;
    if stored.is_none() {
        arm(state, &route)?;
    }
    Ok(())
}

/// The key of the order in the book: its source user and its id.
pub(super) fn order_row(route: &CanonicalValue) -> Result<String, EntityKernelError> {
    let source_user = nested_text(route, "source", "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(KIND, "SOURCE_ENTITY_MISSING"))?;
    Ok(format!("{source_user}:{}", order_id(route)?))
}

/// Whether the order rests in this Entity's own book. TS `hasCrossJurisdictionBookOrder`.
pub(super) fn has_book_order(
    state: &EntityStateSlice,
    route: &CanonicalValue,
) -> Result<bool, EntityKernelError> {
    let row = order_row(route)?;
    let book = state.orderbook.as_ref();
    Ok(book.is_some_and(|book| book.pair_by_order.contains_key(&row)))
}

fn account_needs(view: &LocalAccountFinancialView, route: &CanonicalValue, order_id: &str) -> bool {
    let pull_open = |name| {
        field(route, name)
            .and_then(|pull| text(pull, "pullId"))
            .is_some_and(|pull_id| view.pulls.contains_key(pull_id))
    };
    // A dispute still reads the route, and only a reopened Account is done with it.
    !view.active
        || pull_open("sourcePull")
        || pull_open("targetPull")
        || view.queued_order_ids.contains(order_id)
        || view
            .staged
            .iter()
            .any(|tx| tx.cross_j_order_id() == Some(order_id))
}

/// The Accounts of this Entity that carry a leg of the route.
pub(super) fn local_accounts(state: &EntityStateSlice, route: &CanonicalValue) -> Vec<String> {
    let local = normalized(&state.entity_id);
    ["source", "target"]
        .into_iter()
        .filter_map(|leg| {
            let first = nested_text(route, leg, "entityId").map(normalized)?;
            let second = nested_text(route, leg, "counterpartyEntityId").map(normalized)?;
            if first == local {
                Some(second)
            } else {
                (second == local).then_some(first)
            }
        })
        .filter(|account| state.known_accounts.contains(account))
        .collect()
}

/// While this is true the route must stay: something in this Entity's own state still names the order.
pub(super) fn is_needed(
    state: &EntityStateSlice,
    account_views: &AccountViews,
    route: &CanonicalValue,
) -> Result<bool, EntityKernelError> {
    if has_book_order(state, route)? {
        return Ok(true);
    }
    let order_id = order_id(route)?;
    for account in local_accounts(state, route) {
        let view = account_views
            .get(&account)
            .ok_or_else(|| invalid(KIND, format!("ACCOUNT_VIEW_MISSING:{account}")))?;
        if account_needs(view, route, order_id) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn forget(
    state: &mut EntityStateSlice,
    route: &CanonicalValue,
) -> Result<(), EntityKernelError> {
    collection(&mut state.cross_jurisdiction_swaps).remove(order_id(route)?)?;
    Ok(())
}

/// Why this user's Account may not leave one more order waiting for its Pulls, or `None`.
pub(super) fn waiting_place_error(
    state: &EntityStateSlice,
    account_views: &AccountViews,
    user: &str,
) -> Option<String> {
    if !account_views.get(user).is_some_and(|view| view.active) {
        return Some("source Account is not active".into());
    }
    let max = xln_rscore_engine::MAX_ACCOUNT_CROSS_J_SWAP_OFFERS;
    let waiting = state
        .cross_jurisdiction_swaps
        .iter()
        .flat_map(|routes| routes.keyed_values())
        .filter(|(_, stored)| {
            matches!(text(stored, "status"), Some("intent" | "target_prepared"))
                && nested_text(stored, "source", "entityId")
                    .map(normalized)
                    .as_deref()
                    == Some(user)
        })
        .count();
    (waiting >= max).then(|| format!("too many waiting orders: max {max}"))
}
