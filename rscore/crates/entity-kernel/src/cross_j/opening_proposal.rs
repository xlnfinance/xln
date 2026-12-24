//! Pure selection of the cross-j legs that one Account may propose now.
//!
//! The sibling views are transient Runtime/Entity replica projections. They
//! are never committed, serialized, or promoted into an alternate Account
//! authority: the selected transactions remain exact members of the local
//! Account mempool.

use std::collections::{BTreeMap, BTreeSet};

use thiserror::Error;
use xln_rscore_batch::{
    ResidentCrossJOpeningAccountView, cross_j_close_order_id, is_late_cross_j_opening,
};
use xln_rscore_engine::AccountTx;
use xln_rscore_protocol::CanonicalValue;

use crate::types::EntityCanonicalCollection;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CrossJOpeningSiblingEntityView {
    pub entity_id: String,
    pub signer_id: String,
    /// A close names only its order; these routes name the other half.
    pub routes: Option<EntityCanonicalCollection>,
    pub accounts: Vec<ResidentCrossJOpeningAccountView>,
    /// The Entity applies its chain events before its leg, and one of them may close its Account.
    pub has_pending_j_event: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CrossJOpeningProposalSelection {
    Ordinary,
    /// The locks and closes of these orders wait for their other half.
    /// Neither ever holds back other work: closes free the capacity an opening needs.
    Wait {
        held_orders: BTreeSet<String>,
    },
    Selected(Vec<AccountTx>),
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CrossJOpeningSelectionError {
    #[error("CROSS_J_OPENING_LOCAL_ROLE_INVALID:{order_id}:{local_entity_id}")]
    LocalRoleInvalid {
        order_id: String,
        local_entity_id: String,
    },
    #[error("CROSS_J_OPENING_SIBLING_BINDING_REQUIRED:{order_id}")]
    SiblingBindingRequired { order_id: String },
    #[error("CROSS_J_OPENING_SIBLING_REPLICA_MISSING:{sibling_key}")]
    SiblingReplicaMissing { sibling_key: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SiblingBinding {
    entity_id: String,
    signer_id: String,
    account_id: String,
}

fn normalized(value: &str) -> String {
    super::trim_ecmascript(value).to_ascii_lowercase()
}

fn text<'a>(value: &'a CanonicalValue, name: &str) -> Option<&'a str> {
    match value.field(name)? {
        CanonicalValue::String(value) => Some(value),
        _ => None,
    }
}

fn nested_text<'a>(value: &'a CanonicalValue, parent: &str, name: &str) -> Option<&'a str> {
    text(value.field(parent)?, name)
}

/// Order ids are exact: two that differ only in letter case are two orders, never one cohort.
fn opening_order_id(tx: &AccountTx) -> Option<&str> {
    match tx {
        AccountTx::CrossPullLock { .. } => tx.cross_j_order_id(),
        _ => None,
    }
}

fn select_opening_txs(txs: &[AccountTx], order_ids: &BTreeSet<String>) -> Vec<AccountTx> {
    txs.iter()
        .filter(|tx| opening_order_id(tx).is_some_and(|order_id| order_ids.contains(order_id)))
        .cloned()
        .collect()
}

/// TS `pairedCrossJSiblingAccount`.
fn sibling_binding(
    local_entity_id: &str,
    order_id: &str,
    route: &CanonicalValue,
) -> Result<SiblingBinding, CrossJOpeningSelectionError> {
    let local = normalized(local_entity_id);
    let Some(binding) = role_binding(&local, route) else {
        return Err(CrossJOpeningSelectionError::LocalRoleInvalid {
            order_id: order_id.to_string(),
            local_entity_id: local,
        });
    };
    if binding.entity_id.is_empty() || binding.signer_id.is_empty() || binding.account_id.is_empty()
    {
        return Err(CrossJOpeningSelectionError::SiblingBindingRequired {
            order_id: order_id.to_string(),
        });
    }
    Ok(binding)
}

fn role_binding(local: &str, route: &CanonicalValue) -> Option<SiblingBinding> {
    let source_entity = normalized(nested_text(route, "source", "entityId").unwrap_or_default());
    let source_hub =
        normalized(nested_text(route, "source", "counterpartyEntityId").unwrap_or_default());
    let target_hub = normalized(nested_text(route, "target", "entityId").unwrap_or_default());
    let target_entity =
        normalized(nested_text(route, "target", "counterpartyEntityId").unwrap_or_default());
    match local {
        value if value == source_entity => {
            Some(binding(target_entity, route, "targetSignerId", target_hub))
        }
        value if value == source_hub => Some(binding(
            target_hub,
            route,
            "targetHubSignerId",
            target_entity,
        )),
        value if value == target_hub => Some(binding(
            source_hub,
            route,
            "sourceHubSignerId",
            source_entity,
        )),
        value if value == target_entity => {
            Some(binding(source_entity, route, "sourceSignerId", source_hub))
        }
        _ => None,
    }
}

fn binding(
    entity_id: String,
    route: &CanonicalValue,
    signer_field: &str,
    account_id: String,
) -> SiblingBinding {
    SiblingBinding {
        entity_id,
        signer_id: normalized(text(route, signer_field).unwrap_or_default()),
        account_id,
    }
}

fn sibling_key(binding: &SiblingBinding) -> String {
    format!(
        "{}:{}:{}",
        binding.entity_id, binding.signer_id, binding.account_id
    )
}

/// The cross-market legs of one Account whose other half belongs to this exact sibling Account.
struct CrossJLegs {
    sibling: SiblingBinding,
    openings: BTreeSet<String>,
    closes: BTreeSet<String>,
}

/// TS `crossJLegs`, in sibling order.
fn cross_j_legs(
    entity_id: &str,
    routes: Option<&EntityCanonicalCollection>,
    txs: &[AccountTx],
) -> Result<Vec<CrossJLegs>, CrossJOpeningSelectionError> {
    let mut legs = BTreeMap::<String, CrossJLegs>::new();
    for tx in txs {
        let opening = opening_order_id(tx);
        let close = cross_j_close_order_id(tx);
        let route = match tx {
            AccountTx::CrossPullLock { data } => data.field("route"),
            _ => close.and_then(|order_id| routes?.get(order_id)),
        };
        let (Some(order_id), Some(route)) = (opening.or(close), route) else {
            continue;
        };
        let sibling = sibling_binding(entity_id, order_id, route)?;
        let leg = legs
            .entry(sibling_key(&sibling))
            .or_insert_with(|| CrossJLegs {
                sibling,
                openings: BTreeSet::new(),
                closes: BTreeSet::new(),
            });
        let orders = if opening.is_some() {
            &mut leg.openings
        } else {
            &mut leg.closes
        };
        orders.insert(order_id.to_string());
    }
    Ok(legs.into_values().collect())
}

/// The legs whose other half belongs to Account `account_id` of `entity_id`.
fn legs_for(legs: Vec<CrossJLegs>, entity_id: &str, account_id: &str) -> Option<CrossJLegs> {
    let (entity_id, account_id) = (normalized(entity_id), normalized(account_id));
    legs.into_iter()
        .find(|legs| legs.sibling.entity_id == entity_id && legs.sibling.account_id == account_id)
}

fn sibling_entity<'a>(
    binding: &SiblingBinding,
    siblings: &'a [CrossJOpeningSiblingEntityView],
) -> Option<&'a CrossJOpeningSiblingEntityView> {
    siblings.iter().find(|view| {
        normalized(&view.entity_id) == binding.entity_id
            && normalized(&view.signer_id) == binding.signer_id
    })
}

fn account_of<'a>(
    entity: &'a CrossJOpeningSiblingEntityView,
    account_id: &str,
) -> Option<&'a ResidentCrossJOpeningAccountView> {
    let mut accounts = entity.accounts.iter();
    accounts.find(|view| normalized(&view.counterparty_entity_id) == account_id)
}

/// TS `isOfEndedOrder`: the order of this lock or close did not open in the Entity of these routes, so
/// nothing of it waits for the sibling.
fn is_of_ended_order(routes: Option<&EntityCanonicalCollection>, tx: &AccountTx) -> bool {
    opening_order_id(tx)
        .or(cross_j_close_order_id(tx))
        .and_then(|order_id| routes?.get(order_id))
        .is_some_and(|route| route.field("openingRefusal").is_some())
}

/// TS `frozenLegs`: the legs that a sibling already froze in its pending frame for this Account.
fn frozen_legs(
    entity_id: &str,
    account_id: &str,
    legs: &[CrossJLegs],
    siblings: &[CrossJOpeningSiblingEntityView],
) -> Result<Option<CrossJLegs>, CrossJOpeningSelectionError> {
    for CrossJLegs { sibling, .. } in legs {
        let Some(entity) = sibling_entity(sibling, siblings) else {
            continue;
        };
        let routes = entity.routes.as_ref();
        let halves = account_of(entity, &sibling.account_id)
            .and_then(|account| account.pending_frame_txs.as_deref())
            .unwrap_or(&[])
            .iter()
            .filter(|tx| !is_of_ended_order(routes, tx))
            .cloned()
            .collect::<Vec<_>>();
        let pending = cross_j_legs(&entity.entity_id, routes, &halves)?;
        if let Some(frozen) = legs_for(pending, entity_id, account_id) {
            return Ok(Some(frozen));
        }
    }
    Ok(None)
}

/// TS `canProposeNow`: a signed settlement freezes the legs until its submission, queued behind, ends it.
/// A disputed Account never proposes.
fn can_propose_legs(account: &ResidentCrossJOpeningAccountView) -> bool {
    account.active && account.legs_can_go
}

/// Both siblings skip an order that fits only one of them, or one proposes a leg its pair cannot join yet.
fn still_fits(account: &ResidentCrossJOpeningAccountView, order_ids: &BTreeSet<String>) -> bool {
    can_propose_legs(account) && order_ids.is_disjoint(&account.blocked_orders)
}

/// What both siblings can propose for one another now, when neither froze anything yet.
enum ReadyPair {
    Closes(BTreeSet<String>),
    Opening(Vec<AccountTx>),
}

fn ready_pair(
    entity_id: &str,
    local: &ResidentCrossJOpeningAccountView,
    legs: &CrossJLegs,
    siblings: &[CrossJOpeningSiblingEntityView],
) -> Result<Option<ReadyPair>, CrossJOpeningSelectionError> {
    let entity = sibling_entity(&legs.sibling, siblings).ok_or_else(|| {
        CrossJOpeningSelectionError::SiblingReplicaMissing {
            sibling_key: sibling_key(&legs.sibling),
        }
    })?;
    // A sibling with no Account to the route's user can never post the other half: the user chose
    // that counterparty, so wait instead of a Runtime halt: only the user loses time.
    let Some(account) = account_of(entity, &legs.sibling.account_id) else {
        return Ok(None);
    };
    if entity.has_pending_j_event {
        return Ok(None);
    }
    let queued = cross_j_legs(&entity.entity_id, entity.routes.as_ref(), &account.mempool)?;
    // It must answer another Account first, and only then this one.
    let account_id = &legs.sibling.account_id;
    if frozen_legs(&entity.entity_id, account_id, &queued, siblings)?.is_some() {
        return Ok(None);
    }
    let Some(queued) = legs_for(queued, entity_id, &local.counterparty_entity_id) else {
        return Ok(None);
    };
    let closes = legs.closes.intersection(&queued.closes).cloned();
    let closes = closes.collect::<BTreeSet<_>>();
    if !closes.is_empty() && account.active {
        return Ok(Some(ReadyPair::Closes(closes)));
    }
    // One order per cohort keeps both Accounts on the same proof-gas boundary.
    for order_id in legs.openings.intersection(&queued.openings) {
        let order = BTreeSet::from([order_id.clone()]);
        if still_fits(local, &order) && still_fits(account, &order) {
            let opening = select_opening_txs(&local.mempool, &order);
            return Ok(Some(ReadyPair::Opening(opening)));
        }
    }
    Ok(None)
}

/// TS `selectCrossJOpeningAccountProposalTxs`. A wallet commits both halves of a cross-market
/// opening or close or neither, so both siblings must freeze halves of the same orders:
/// - a sibling froze halves for this Account: propose exactly those, or no half until they can go;
/// - otherwise propose a half only while the other one is queued too. Closes go first: they free capacity.
///
/// A half waits for its sibling only while the order can still open. A lock that came up too late or
/// without room is ordinary work: its own proposal drops it and ends the order in both siblings. A half of
/// an order that is over goes alone, so that the wallet refuses it and the person sees the reason. It shares
/// its frame with nothing, because its mark speaks for the whole frame.
/// Counterexample: one half is dropped, and the other then waits for it without an end.
pub fn select_cross_j_opening_proposal(
    local_entity_id: &str,
    routes: Option<&EntityCanonicalCollection>,
    local: &ResidentCrossJOpeningAccountView,
    siblings: &[CrossJOpeningSiblingEntityView],
    now_ms: u64,
) -> Result<CrossJOpeningProposalSelection, CrossJOpeningSelectionError> {
    let can_propose = can_propose_legs(local);
    let opens_nothing = |tx: &AccountTx| {
        is_late_cross_j_opening(tx, now_ms)
            || (can_propose
                && opening_order_id(tx).is_some_and(|id| local.blocked_orders.contains(id)))
    };
    let lone = |tx: &&AccountTx| is_of_ended_order(routes, tx) && !opens_nothing(tx);
    if can_propose && let Some(tx) = local.mempool.iter().find(lone) {
        return Ok(CrossJOpeningProposalSelection::Selected(vec![tx.clone()]));
    }
    let waiting = local
        .mempool
        .iter()
        .filter(|tx| !is_of_ended_order(routes, tx) && !opens_nothing(tx))
        .cloned()
        .collect::<Vec<_>>();
    let legs = cross_j_legs(local_entity_id, routes, &waiting)?;
    if legs.is_empty() {
        return Ok(CrossJOpeningProposalSelection::Ordinary);
    }
    let all_but = |released: &BTreeSet<String>| CrossJOpeningProposalSelection::Wait {
        held_orders: legs
            .iter()
            .flat_map(|legs| legs.openings.iter().chain(&legs.closes))
            .filter(|order_id| !released.contains(*order_id))
            .cloned()
            .collect(),
    };
    let none = BTreeSet::new();
    let account_id = &local.counterparty_entity_id;
    let queued = cross_j_legs(local_entity_id, routes, &local.mempool)?;
    if let Some(frozen) = frozen_legs(local_entity_id, account_id, &queued, siblings)? {
        let waits = |order_id: &String| {
            legs.iter()
                .any(|legs| legs.openings.contains(order_id) || legs.closes.contains(order_id))
        };
        if !frozen.openings.iter().chain(&frozen.closes).all(waits) {
            return Ok(all_but(&none));
        }
        if frozen.openings.is_empty() {
            return Ok(all_but(&frozen.closes));
        }
        return Ok(if still_fits(local, &frozen.openings) {
            let opening = select_opening_txs(&local.mempool, &frozen.openings);
            CrossJOpeningProposalSelection::Selected(opening)
        } else {
            all_but(&none)
        });
    }
    for legs in &legs {
        match ready_pair(local_entity_id, local, legs, siblings)? {
            Some(ReadyPair::Closes(closes)) => return Ok(all_but(&closes)),
            Some(ReadyPair::Opening(txs)) => {
                return Ok(CrossJOpeningProposalSelection::Selected(txs));
            }
            None => {}
        }
    }
    Ok(all_but(&none))
}

/// TS `hasAccountWorkNow` for one Account whose queue holds work: a leg that waits for its sibling is not
/// work yet. A late lock is no work either: it only drops out of the next frame that something else causes.
pub fn can_propose_beside_waiting_legs(
    selection: &CrossJOpeningProposalSelection,
    local: &ResidentCrossJOpeningAccountView,
    now_ms: u64,
) -> bool {
    let held = match selection {
        CrossJOpeningProposalSelection::Selected(_) => return true,
        CrossJOpeningProposalSelection::Wait { held_orders } => Some(held_orders),
        CrossJOpeningProposalSelection::Ordinary => None,
    };
    let goes_now = |tx: &AccountTx| {
        let order_id = opening_order_id(tx).or(cross_j_close_order_id(tx));
        let is_held = |id: &str| held.is_some_and(|held| held.contains(id));
        !is_late_cross_j_opening(tx, now_ms) && !order_id.is_some_and(is_held)
    };
    local.has_other_work || (local.legs_can_go && local.mempool.iter().any(goes_now))
}

#[cfg(test)]
mod tests {

    use super::*;

    fn object(fields: impl IntoIterator<Item = (&'static str, CanonicalValue)>) -> CanonicalValue {
        CanonicalValue::Object(
            fields
                .into_iter()
                .map(|(key, value)| (key.to_string(), value))
                .collect(),
        )
    }

    fn string(value: &str) -> CanonicalValue {
        CanonicalValue::String(value.to_string())
    }

    fn route(order_id: &str) -> CanonicalValue {
        object([
            ("orderId", string(order_id)),
            ("sourceSignerId", string("source-user-signer")),
            ("sourceHubSignerId", string("source-hub-signer")),
            ("targetHubSignerId", string("target-hub-signer")),
            ("targetSignerId", string("target-user-signer")),
            (
                "source",
                object([
                    (
                        "entityId",
                        string(
                            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                        ),
                    ),
                    (
                        "counterpartyEntityId",
                        string(
                            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                        ),
                    ),
                ]),
            ),
            (
                "target",
                object([
                    (
                        "entityId",
                        string(
                            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
                        ),
                    ),
                    (
                        "counterpartyEntityId",
                        string(
                            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
                        ),
                    ),
                ]),
            ),
        ])
    }

    fn pull(order_id: &str) -> AccountTx {
        AccountTx::CrossPullLock {
            data: object([("route", route(order_id))]),
        }
    }

    fn ordinary() -> AccountTx {
        AccountTx::SwapCancelRequest {
            offer_id: "ordinary".into(),
        }
    }

    fn sibling(
        entity_id: &str,
        signer_id: &str,
        account_id: &str,
        mempool: Vec<AccountTx>,
        pending_frame_txs: Option<Vec<AccountTx>>,
    ) -> CrossJOpeningSiblingEntityView {
        CrossJOpeningSiblingEntityView {
            entity_id: entity_id.to_string(),
            signer_id: signer_id.to_string(),
            accounts: vec![ResidentCrossJOpeningAccountView {
                counterparty_entity_id: account_id.to_string(),
                mempool,
                pending_frame_txs,
                active: true,
                legs_can_go: true,
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    fn select(
        local_entity_id: &str,
        counterparty_entity_id: &str,
        mempool: &[AccountTx],
        siblings: &[CrossJOpeningSiblingEntityView],
    ) -> Result<CrossJOpeningProposalSelection, CrossJOpeningSelectionError> {
        let local = ResidentCrossJOpeningAccountView {
            counterparty_entity_id: counterparty_entity_id.to_string(),
            mempool: mempool.to_vec(),
            active: true,
            legs_can_go: true,
            ..Default::default()
        };
        select_cross_j_opening_proposal(local_entity_id, None, &local, siblings, 0)
    }

    #[test]
    fn ordinary_mempool_needs_no_sibling_view() {
        assert_eq!(
            select(
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                &[ordinary()],
                &[]
            ),
            Ok(CrossJOpeningProposalSelection::Ordinary)
        );
    }

    #[test]
    fn lexical_intersection_selects_one_order_and_preserves_local_order_and_duplicates() {
        let local = vec![ordinary(), pull("a"), pull("b"), pull("a")];
        let sibling = sibling(
            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            "target-user-signer",
            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            vec![pull("b"), pull("a")],
            None,
        );
        assert_eq!(
            select(
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                &local,
                &[sibling]
            ),
            Ok(CrossJOpeningProposalSelection::Selected(vec![
                pull("a"),
                pull("a")
            ]))
        );
    }

    #[test]
    fn missing_reciprocal_leg_waits() {
        let view = sibling(
            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            "target-user-signer",
            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            vec![pull("other")],
            None,
        );
        assert_eq!(
            select(
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                &[pull("a")],
                &[view]
            ),
            Ok(CrossJOpeningProposalSelection::Wait {
                held_orders: ["a".to_string()].into()
            })
        );
    }

    #[test]
    fn pending_opening_freezes_exact_existing_cohort() {
        let cohort = vec![pull("b"), pull("a")];
        let local = vec![pull("b"), ordinary(), pull("a")];
        let view = sibling(
            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            "target-user-signer",
            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            vec![pull("later")],
            Some(vec![pull("a"), pull("b")]),
        );
        assert_eq!(
            select(
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                &local,
                &[view]
            ),
            Ok(CrossJOpeningProposalSelection::Selected(cohort))
        );
    }

    #[test]
    fn pending_opening_with_unavailable_member_waits() {
        let view = sibling(
            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            "target-user-signer",
            "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            vec![],
            Some(vec![pull("a"), pull("b")]),
        );
        assert_eq!(
            select(
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                &[pull("a")],
                &[view]
            ),
            Ok(CrossJOpeningProposalSelection::Wait {
                held_orders: ["a".to_string()].into()
            })
        );
    }

    #[test]
    fn all_four_roles_resolve_the_exact_sibling_binding() {
        let cases = [
            (
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
                "target-user-signer",
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
            ),
            (
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
                "target-hub-signer",
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            ),
            (
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                "source-hub-signer",
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            ),
            (
                "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
                "0xf3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3",
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "source-user-signer",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            ),
        ];
        for (local, counterparty, sibling_entity, signer, sibling_account) in cases {
            let view = sibling(
                sibling_entity,
                signer,
                sibling_account,
                vec![pull("a")],
                None,
            );
            assert_eq!(
                select(local, counterparty, &[pull("a")], &[view]),
                Ok(CrossJOpeningProposalSelection::Selected(vec![pull("a")]))
            );
        }
    }

    #[test]
    fn missing_replica_and_account_fail_loudly() {
        let missing_replica = select(
            "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
            "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
            &[pull("a")],
            &[],
        );
        assert!(matches!(
            missing_replica,
            Err(CrossJOpeningSelectionError::SiblingReplicaMissing { .. })
        ));

        let view = sibling(
            "0xf4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4",
            "target-user-signer",
            "wrong-account",
            vec![pull("a")],
            None,
        );
        assert!(matches!(
            select(
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                &[pull("a")],
                &[view]
            ),
            Ok(CrossJOpeningProposalSelection::Wait { .. })
        ));
    }

    #[test]
    fn missing_signer_binding_fails_loudly() {
        let mut invalid_route = route("a");
        let CanonicalValue::Object(fields) = &mut invalid_route else {
            unreachable!()
        };
        fields.retain(|(key, _)| key != "targetSignerId");
        let tx = AccountTx::CrossPullLock {
            data: object([("route", invalid_route)]),
        };
        assert_eq!(
            select(
                "0xf2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2",
                "0xf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
                &[tx],
                &[]
            ),
            Err(CrossJOpeningSelectionError::SiblingBindingRequired {
                order_id: "a".into()
            })
        );
    }
}
