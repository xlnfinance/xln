//! How long an Entity keeps a cross-market route. Parity target:
//! core/entity/tx/handlers/cross-j/route-lifetime.ts and core/extensions/cross-j/deadlines.ts.

use xln_rscore_protocol::{CanonicalValue, JS_MAX_SAFE_INTEGER};

use super::{collection, field, invalid, nested_text, normalized, terminal_route, text, unsigned};
use crate::local_financial::LocalAccountFinancialView;
use crate::scheduler::{ScheduledHook, ScheduledHookKind, schedule_hook};
use crate::{EntityKernelError, EntityStateSlice, EntityTxKind};

type AccountViews = std::collections::BTreeMap<String, LocalAccountFinancialView>;

const KIND: EntityTxKind = EntityTxKind::OrderbookSweepCrossJurisdiction;
const DAY_MS: u64 = 24 * 60 * 60 * 1_000;
/// No order lives longer. This bounds how many finished orders an Entity still has to keep.
const MAX_ORDER_MS: u64 = 30 * DAY_MS;
const EXPIRY_TOO_FAR: &str = "expiry is more than 30 days ahead";
/// How often a route that something still names is looked at again after its end.
const ROUTE_RECHECK_MS: u64 = DAY_MS;

/// Why no order with this expiry can open at `now`, or `None`.
pub(super) fn expiry_error(route: &CanonicalValue, now: u64) -> Option<&'static str> {
    let Some(expires_at) =
        unsigned(route, "expiresAt").filter(|at| (1_000..=JS_MAX_SAFE_INTEGER).contains(at))
    else {
        return Some("expiry invalid");
    };
    if expires_at <= now {
        return Some("expired");
    }
    (expires_at > now.saturating_add(MAX_ORDER_MS)).then_some(EXPIRY_TOO_FAR)
}

/// Why an Entity that does not know this order never starts to keep it, or `None`.
pub(super) fn new_route_error(
    route: &CanonicalValue,
    now: u64,
) -> Result<Option<&'static str>, EntityKernelError> {
    if now >= end(route)? {
        return Ok(Some("the order is over"));
    }
    Ok((expires_at(route)? > now.saturating_add(MAX_ORDER_MS)).then_some(EXPIRY_TOO_FAR))
}

fn expires_at(route: &CanonicalValue) -> Result<u64, EntityKernelError> {
    unsigned(route, "expiresAt").ok_or_else(|| invalid(KIND, "EXPIRY_INVALID"))
}

/// From this moment, in milliseconds, no chain accepts a claim for the order.
pub(crate) fn end(route: &CanonicalValue) -> Result<u64, EntityKernelError> {
    let Some(pull) = field(route, "targetPull") else {
        return expires_at(route);
    };
    unsigned(pull, "deadline")
        .and_then(|deadline| deadline.checked_add(1)?.checked_mul(1_000))
        .ok_or_else(|| invalid(KIND, "TARGET_DEADLINE_INVALID"))
}

fn order_id(route: &CanonicalValue) -> Result<&str, EntityKernelError> {
    text(route, "orderId").ok_or_else(|| invalid(KIND, "ORDER_ID_MISSING"))
}

pub(super) fn is_source_hub(state: &EntityStateSlice, route: &CanonicalValue) -> bool {
    nested_text(route, "source", "counterpartyEntityId")
        .is_some_and(|hub| normalized(hub) == normalized(&state.entity_id))
}

fn wake_at(
    state: &mut EntityStateSlice,
    route: &CanonicalValue,
    trigger_at: u64,
) -> Result<(), EntityKernelError> {
    let order_id = order_id(route)?;
    let crontab = state
        .crontab
        .as_mut()
        .ok_or_else(|| invalid(KIND, format!("CROSS_J_EXPIRY_CRONTAB_MISSING:{order_id}")))?;
    schedule_hook(
        crontab,
        ScheduledHook {
            id: format!("cross-j-expiry:{order_id}"),
            trigger_at,
            kind: ScheduledHookKind::CrossJOrderbookSweep {
                order_id: order_id.into(),
            },
        },
    )
}

/// One wake per stored route owns the rest of its life: the source Hub closes an open order at its
/// expiry, and everyone forgets the order once neither chain can pay it any more.
pub(super) fn arm(
    state: &mut EntityStateSlice,
    route: &CanonicalValue,
) -> Result<(), EntityKernelError> {
    let (now, expires_at, end) = (state.timestamp, expires_at(route)?, end(route)?);
    let trigger_at = if now < expires_at && is_source_hub(state, route) && !terminal_route(route) {
        expires_at
    } else if now < end {
        end
    } else {
        now.saturating_add(ROUTE_RECHECK_MS)
    };
    wake_at(state, route, trigger_at)
}

/// An opening that commits after the expiry never trades: the source Hub closes it in the next wake.
pub(super) fn arm_late_opening(
    state: &mut EntityStateSlice,
    route: &CanonicalValue,
) -> Result<(), EntityKernelError> {
    wake_at(state, route, state.timestamp.saturating_add(1))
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
        || view.swap_offers.contains_key(order_id)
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
