//! How long an Entity keeps a cross-market route. Parity target:
//! core/entity/tx/handlers/cross-j/route-lifetime.ts and core/extensions/cross-j/deadlines.ts.

use xln_rscore_engine::cross_j_route::absolute_deadlines;
use xln_rscore_protocol::CanonicalValue;

use super::{collection, field, invalid, nested_text, normalized, text, unsigned};
use crate::local_financial::LocalAccountFinancialView;
use crate::scheduler::{ScheduledHook, ScheduledHookKind, schedule_hook};
use crate::{EntityKernelError, EntityStateSlice, EntityTxKind};

type AccountViews = std::collections::BTreeMap<String, LocalAccountFinancialView>;

const KIND: EntityTxKind = EntityTxKind::OrderbookSweepCrossJurisdiction;
/// How often a route that something still names is looked at again after its end.
const ROUTE_RECHECK_MS: u64 = DAY_MS;
const DAY_MS: u64 = 24 * 60 * 60 * 1_000;

/// Why no order created at that time can open at `now`, or `None`. TS `crossJOpeningTimeError`.
pub(super) fn opening_time_error(
    route: &CanonicalValue,
    now: u64,
) -> Result<Option<&'static str>, EntityKernelError> {
    if is_source_claim_due(route, now)? {
        return Ok(Some("too late to open its Pulls"));
    }
    new_route_error(route, now)
}

/// Why an Entity that does not know this order never starts to keep it, or `None`. The two bounds
/// together keep every order for about five days at most.
pub(super) fn new_route_error(
    route: &CanonicalValue,
    now: u64,
) -> Result<Option<&'static str>, EntityKernelError> {
    if now >= end(route)? {
        return Ok(Some("the order is over"));
    }
    let created_at =
        unsigned(route, "createdAt").ok_or_else(|| invalid(KIND, "CREATED_AT_INVALID"))?;
    Ok((created_at > now.saturating_add(DAY_MS)).then_some("the order was created in the future"))
}

pub(super) fn is_source_claim_due(
    route: &CanonicalValue,
    now: u64,
) -> Result<bool, EntityKernelError> {
    xln_rscore_engine::cross_j_route::is_source_claim_due(route, now)
        .map_err(|error| invalid(KIND, error))
}

/// From this moment, in milliseconds, no chain accepts a claim for the order.
pub(crate) fn end(route: &CanonicalValue) -> Result<u64, EntityKernelError> {
    let (_, target) = absolute_deadlines(route).map_err(|error| invalid(KIND, error))?;
    Ok((target.get() + 1) * 1_000)
}

fn order_id(route: &CanonicalValue) -> Result<&str, EntityKernelError> {
    text(route, "orderId").ok_or_else(|| invalid(KIND, "ORDER_ID_MISSING"))
}

/// One wake per stored route: once neither chain can pay the order, everyone forgets it. The wake never closes an order.
/// Only the user's cancel through the Hub, or a dispute, does that (see core/extensions/cross-j/deadlines.ts).
pub(super) fn arm(
    state: &mut EntityStateSlice,
    route: &CanonicalValue,
) -> Result<(), EntityKernelError> {
    let (now, end) = (state.timestamp, end(route)?);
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

pub(super) fn admission_key(route: &CanonicalValue) -> Result<String, EntityKernelError> {
    let source_entity = nested_text(route, "source", "entityId")
        .map(normalized)
        .ok_or_else(|| invalid(KIND, "SOURCE_ENTITY_MISSING"))?;
    Ok(format!("{source_entity}:{}", order_id(route)?))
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
    let key = admission_key(route)?;
    let admission_open = state
        .cross_jurisdiction_book_admissions
        .as_ref()
        .and_then(|admissions| admissions.get(&key))
        .is_some_and(|admission| text(admission, "status") != Some("closed"));
    let in_book = state
        .orderbook
        .as_ref()
        .is_some_and(|book| book.pair_by_order.contains_key(&key));
    if admission_open || in_book {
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
    if let Some(admissions) = state.cross_jurisdiction_book_admissions.as_mut() {
        admissions.remove(&admission_key(route)?)?;
    }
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
