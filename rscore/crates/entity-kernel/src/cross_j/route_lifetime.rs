//! How long an Entity keeps a cross-market route. Parity target:
//! core/entity/tx/handlers/cross-j/route-lifetime.ts and core/extensions/cross-j/deadlines.ts.

use xln_rscore_batch::{AccountInput, AccountInputKind};
use xln_rscore_engine::AccountTx;
use xln_rscore_engine::cross_j_route::{OpeningRefusal, ROUTE_RECHECK_MS, opening_end_ms};
use xln_rscore_protocol::CanonicalValue;

use super::{
    CrossJurisdictionApplyResult, collection, field, invalid, nested_text, normalized, number,
    projected, route_participants, routed_for_route, set, string, terminal_route, text, unsigned,
};
use crate::local_financial::LocalAccountFinancialView;
use crate::scheduler::{ScheduledHook, ScheduledHookKind, schedule_hook};
use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice, EntityTxKind};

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

/// The ids of both Pulls of the order. An order that was never materialized has none.
pub(super) fn pull_ids(route: &CanonicalValue) -> impl Iterator<Item = &str> {
    ["sourcePull", "targetPull"]
        .into_iter()
        .filter_map(move |name| text(field(route, name)?, "pullId"))
}

fn holds_pull(view: &LocalAccountFinancialView, route: &CanonicalValue) -> bool {
    pull_ids(route).any(|pull_id| view.pulls.contains_key(pull_id))
}

fn account_needs(view: &LocalAccountFinancialView, route: &CanonicalValue, order_id: &str) -> bool {
    // A dispute still reads the route, and only a reopened Account is done with it.
    !view.active
        || holds_pull(view, route)
        || view.queued_order_ids.contains_key(order_id)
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

/// The person has one day to read why the order did not open. A Hub tells nobody. TS `isOpeningRefusalUnread`.
pub(super) fn is_refusal_unread(state: &EntityStateSlice, route: &CanonicalValue) -> bool {
    let read_until = unsigned(route, "updatedAt").map(|at| at.saturating_add(ROUTE_RECHECK_MS));
    field(route, "openingRefusal").is_some()
        && read_until.is_some_and(|until| state.timestamp < until)
        && route_edge(route, &state.entity_id).is_some_and(|edge| !edge.is_hub)
}

/// What an Entity knows of an order that may still open: the permission of the user, else the stored route.
/// TS `crossJurisdictionOpeningRoute`.
pub(super) fn opening_route<'a>(
    state: &'a EntityStateSlice,
    order_id: &str,
) -> Option<&'a CanonicalValue> {
    [
        &state.cross_jurisdiction_authorizations,
        &state.cross_jurisdiction_swaps,
    ]
    .into_iter()
    .find_map(|routes| routes.as_ref()?.get(order_id))
}

/// The other Entity of this side in an order, and the partner of this Entity's own Account in it.
pub(super) struct RouteEdge {
    pub sibling: String,
    pub partner: String,
    is_hub: bool,
}

/// TS `crossJurisdictionRouteEdge`.
pub(super) fn route_edge(route: &CanonicalValue, entity_id: &str) -> Option<RouteEdge> {
    let entity_id = normalized(entity_id);
    let [source_user, source_hub, target_hub, target_user] = &route_participants(route);
    [
        (source_user, target_user, source_hub, false),
        (source_hub, target_hub, source_user, true),
        (target_user, source_user, target_hub, false),
        (target_hub, source_hub, target_user, true),
    ]
    .into_iter()
    .find(|(entity, ..)| **entity == entity_id)
    .map(|(_, sibling, partner, is_hub)| RouteEdge {
        sibling: sibling.clone(),
        partner: partner.clone(),
        is_hub,
    })
}

/// The edge of a Hub Entity that registered its half of an order that is not over.
fn registered_hub_edge(route: &CanonicalValue, entity_id: &str) -> Option<RouteEdge> {
    let is_registered = field(route, "sourcePull").is_some() && !terminal_route(route);
    route_edge(route, entity_id).filter(|edge| edge.is_hub && is_registered)
}

/// The Pulls of an order that this Hub Entity may still end: it may while its Account holds none of them. Empty when
/// there is no such order.
pub(crate) fn unanswered_pulls(state: &EntityStateSlice, order_id: &str) -> Vec<String> {
    let routes = state.cross_jurisdiction_swaps.as_ref();
    routes
        .and_then(|routes| routes.get(order_id))
        .filter(|route| registered_hub_edge(route, &state.entity_id).is_some())
        .into_iter()
        .flat_map(pull_ids)
        .map(str::to_string)
        .collect()
}

/// The partner of the order, when this Hub Entity registered its half and that half is neither committed here nor
/// over. TS `isUnansweredHubOpening`.
pub(super) fn unanswered_hub_partner(
    state: &EntityStateSlice,
    account_views: &AccountViews,
    route: &CanonicalValue,
) -> Result<Option<String>, EntityKernelError> {
    let Some(edge) = registered_hub_edge(route, &state.entity_id) else {
        return Ok(None);
    };
    let committed = match account_views.get(&edge.partner) {
        Some(view) => holds_pull(view, route),
        None if !state.known_accounts.contains(&edge.partner) => false,
        None => {
            let detail = format!("ACCOUNT_VIEW_MISSING:{}", edge.partner);
            return Err(invalid(KIND, detail));
        }
    };
    Ok((!committed).then_some(edge.partner))
}

/// Whether the half of the order is in a frame that the peer can still answer.
pub(super) fn is_on_its_way(account_views: &AccountViews, partner: &str, order_id: &str) -> bool {
    let view = account_views.get(partner);
    view.and_then(|view| view.queued_order_ids.get(order_id)) == Some(&true)
}

/// The order did not open here. The first reason stays with the route for the person, and the other Entity of this side
/// hears it in the same Runtime frame: a wallet gives up both permissions, a Hub sends its other half alone.
///
/// Only an order that never opened here ends so. A wallet holds its permission until the pair commits and stores no
/// route before that, so an open order is never shown as refused, whatever a second half of it was answered. Without a
/// permission `is_unanswered` says whether this Hub Entity still waits for its half.
///
/// `account` is the Account whose half ended. Counterexample: another Hub sends a half under the id of this order, and
/// the refusal of that half must not end the order. TS `endCrossJurisdictionOpening`.
pub(crate) fn end_opening(
    state: &mut EntityStateSlice,
    order_id: &str,
    reason: OpeningRefusal,
    account: Option<&str>,
    is_unanswered: bool,
) -> Result<CrossJurisdictionApplyResult, EntityKernelError> {
    let permissions = state.cross_jurisdiction_authorizations.as_ref();
    let has_permission = permissions.is_some_and(|routes| routes.get(order_id).is_some());
    let ended = opening_route(state, order_id)
        .filter(|_| has_permission || is_unanswered)
        .and_then(|route| Some((route.clone(), route_edge(route, &state.entity_id)?)))
        .filter(|(_, edge)| account.is_none_or(|account| account == edge.partner));
    let Some((mut route, edge)) = ended else {
        return Ok(Default::default());
    };
    let updated_at = number(state.timestamp, KIND, "TIMESTAMP")?;
    set(&mut route, "status", string("cancelled"))?;
    set(&mut route, "updatedAt", updated_at)?;
    set(&mut route, "openingRefusal", string(reason.as_str()))?;
    store(state, route.clone())?;
    if has_permission {
        collection(&mut state.cross_jurisdiction_authorizations).remove(order_id)?;
    }
    let command = projected(
        EntityTxKind::RequestCrossJurisdictionClear,
        CanonicalValue::Object(vec![
            ("openingRefusal".into(), string(reason.as_str())),
            ("orderId".into(), string(order_id)),
        ]),
    )?;
    let sibling = routed_for_route(&route, &edge.sibling, vec![command], KIND)?;
    let reason = reason.as_str();
    Ok(CrossJurisdictionApplyResult {
        outputs: vec![sibling],
        events: vec![EntityFrameEvent::Status {
            message: format!("🌉 Cross-j swap {order_id} did not open: {reason}"),
        }],
        ..Default::default()
    })
}

/// The frame of an order that is over here says so. It travels without its other half, and the wallet refuses its lock.
/// TS `withOpeningRefusal`.
pub(crate) fn mark_ended_opening(state: &EntityStateSlice, input: &mut AccountInput) {
    let AccountInputKind::AckFrame { frame, .. } = &mut input.kind else {
        return;
    };
    let routes = state.cross_jurisdiction_swaps.as_ref();
    let is_half = |tx: &&AccountTx| {
        matches!(
            tx,
            AccountTx::CrossPullLock { .. } | AccountTx::CrossPullClose { .. }
        )
    };
    frame.opening_refusal = frame.frame.txs.iter().filter(is_half).find_map(|tx| {
        let route = routes?.get(tx.cross_j_order_id()?)?;
        OpeningRefusal::parse(text(route, "openingRefusal")?)
    });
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
