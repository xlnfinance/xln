//! Pure selection of the cross-j legs that one Account may propose now.
//!
//! The sibling views are transient Runtime/Entity replica projections. They
//! are never committed, serialized, or promoted into an alternate Account
//! authority: the selected transactions remain exact members of the local
//! Account mempool.

use std::collections::{BTreeMap, BTreeSet};

use thiserror::Error;
use xln_rscore_batch::{ResidentCrossJOpeningAccountView, cross_j_close_order_id};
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
    /// No opening goes now, and the closes of these orders wait for their other half.
    /// Neither ever holds back other work: closes free the capacity an opening needs.
    Wait {
        held_closes: BTreeSet<String>,
    },
    Selected(Vec<AccountTx>),
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CrossJOpeningSelectionError {
    #[error("CROSS_J_OPENING_ORDER_ID_REQUIRED")]
    OrderIdRequired,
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
fn required_order_id(value: &CanonicalValue) -> Result<String, CrossJOpeningSelectionError> {
    let order_id = text(value, "orderId").unwrap_or_default();
    (!order_id.is_empty())
        .then(|| order_id.to_string())
        .ok_or(CrossJOpeningSelectionError::OrderIdRequired)
}

fn opening_order_id(tx: &AccountTx) -> Result<Option<String>, CrossJOpeningSelectionError> {
    match tx {
        AccountTx::CrossPullLock { data } => data
            .field("crossJurisdiction")
            .map(required_order_id)
            .transpose(),
        AccountTx::SwapOffer {
            cross_jurisdiction: Some(route),
            ..
        } => required_order_id(route).map(Some),
        _ => Ok(None),
    }
}

fn select_opening_txs(
    txs: &[AccountTx],
    order_ids: &BTreeSet<String>,
) -> Result<Vec<AccountTx>, CrossJOpeningSelectionError> {
    txs.iter()
        .filter_map(|tx| match opening_order_id(tx) {
            Ok(Some(order_id)) if order_ids.contains(&order_id) => Some(Ok(tx.clone())),
            Ok(_) => None,
            Err(error) => Some(Err(error)),
        })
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
        let opening = opening_order_id(tx)?;
        let close = cross_j_close_order_id(tx);
        let route = match tx {
            AccountTx::CrossPullLock { data } => data.field("crossJurisdictionRoute"),
            _ => close.and_then(|order_id| routes?.get(order_id)),
        };
        let is_opening = opening.is_some();
        let (Some(order_id), Some(route)) = (opening.or(close.map(str::to_string)), route) else {
            continue;
        };
        let sibling = sibling_binding(entity_id, &order_id, route)?;
        let leg = legs
            .entry(sibling_key(&sibling))
            .or_insert_with(|| CrossJLegs {
                sibling,
                openings: BTreeSet::new(),
                closes: BTreeSet::new(),
            });
        if is_opening {
            leg.openings.insert(order_id);
        } else {
            leg.closes.insert(order_id);
        }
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
        let pending = account_of(entity, &sibling.account_id)
            .and_then(|account| account.pending_frame_txs.as_deref());
        let pending = cross_j_legs(
            &entity.entity_id,
            entity.routes.as_ref(),
            pending.unwrap_or(&[]),
        )?;
        if let Some(frozen) = legs_for(pending, entity_id, account_id) {
            return Ok(Some(frozen));
        }
    }
    Ok(None)
}

/// An order whose lock cannot go now on one sibling must be skipped by both,
/// or one proposes a leg its pair can never join.
fn still_fits(
    account: &ResidentCrossJOpeningAccountView,
    order_ids: &BTreeSet<String>,
) -> Result<bool, CrossJOpeningSelectionError> {
    Ok(select_opening_txs(&account.mempool, order_ids)?
        .iter()
        .all(|tx| match tx {
            AccountTx::CrossPullLock { data } => {
                text(data, "pullId").is_none_or(|id| !account.blocked_pull_ids.contains(id))
            }
            _ => true,
        }))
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
    // that counterparty, so wait (the route expires and sweeps) instead of a Runtime halt.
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
        if still_fits(local, &order)? && still_fits(account, &order)? {
            let opening = select_opening_txs(&local.mempool, &order)?;
            return Ok(Some(ReadyPair::Opening(opening)));
        }
    }
    Ok(None)
}

/// TS `selectCrossJOpeningAccountProposalTxs`. A wallet commits both halves of a cross-market
/// opening or close or neither, so both siblings must freeze halves of the same orders:
/// - a sibling froze halves for this Account: propose exactly those, or no half until they can go;
/// - otherwise propose a half only while the other one is queued too. Closes go first: they free capacity.
pub fn select_cross_j_opening_proposal(
    local_entity_id: &str,
    routes: Option<&EntityCanonicalCollection>,
    local: &ResidentCrossJOpeningAccountView,
    siblings: &[CrossJOpeningSiblingEntityView],
) -> Result<CrossJOpeningProposalSelection, CrossJOpeningSelectionError> {
    let legs = cross_j_legs(local_entity_id, routes, &local.mempool)?;
    if legs.is_empty() {
        return Ok(CrossJOpeningProposalSelection::Ordinary);
    }
    let without_openings = |closes: &BTreeSet<String>| CrossJOpeningProposalSelection::Wait {
        held_closes: local
            .mempool
            .iter()
            .filter_map(cross_j_close_order_id)
            .filter(|order_id| {
                legs.iter().any(|legs| legs.closes.contains(*order_id))
                    && !closes.contains(*order_id)
            })
            .map(str::to_string)
            .collect(),
    };
    let none = BTreeSet::new();
    let account_id = &local.counterparty_entity_id;
    if let Some(frozen) = frozen_legs(local_entity_id, account_id, &legs, siblings)? {
        let queued = |order_id: &String| {
            legs.iter()
                .any(|legs| legs.openings.contains(order_id) || legs.closes.contains(order_id))
        };
        if !frozen.openings.iter().chain(&frozen.closes).all(queued) {
            return Ok(without_openings(&none));
        }
        if frozen.openings.is_empty() {
            return Ok(without_openings(&frozen.closes));
        }
        return Ok(if still_fits(local, &frozen.openings)? {
            let opening = select_opening_txs(&local.mempool, &frozen.openings)?;
            CrossJOpeningProposalSelection::Selected(opening)
        } else {
            without_openings(&none)
        });
    }
    for legs in &legs {
        match ready_pair(local_entity_id, local, legs, siblings)? {
            Some(ReadyPair::Closes(closes)) => return Ok(without_openings(&closes)),
            Some(ReadyPair::Opening(txs)) => {
                return Ok(CrossJOpeningProposalSelection::Selected(txs));
            }
            None => {}
        }
    }
    Ok(without_openings(&none))
}

/// TS `hasProposableAccount` for one Account whose queue holds work: a leg that waits for its
/// sibling or for capacity is not work yet.
pub fn can_propose_beside_waiting_legs(
    selection: &CrossJOpeningProposalSelection,
    local: &ResidentCrossJOpeningAccountView,
) -> bool {
    let CrossJOpeningProposalSelection::Wait { held_closes } = selection else {
        return true;
    };
    let mut closes = local.mempool.iter().filter_map(cross_j_close_order_id);
    local.has_other_work
        || (local.closes_can_go && closes.any(|order_id| !held_closes.contains(order_id)))
}

#[cfg(test)]
mod tests {
    use num_bigint::BigInt;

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
            data: object([
                ("crossJurisdiction", object([("orderId", string(order_id))])),
                ("crossJurisdictionRoute", route(order_id)),
            ]),
        }
    }

    fn offer(order_id: &str) -> AccountTx {
        AccountTx::SwapOffer {
            offer_id: order_id.to_string(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: BigInt::from(1),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: BigInt::from(2),
            max_fee: BigInt::from(0),
            min_net_receive: BigInt::from(2),
            time_in_force: Some(0),
            price_ticks: None,
            cross_jurisdiction: Some(route(order_id)),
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
            ..Default::default()
        };
        select_cross_j_opening_proposal(local_entity_id, None, &local, siblings)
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
        let local = vec![
            ordinary(),
            offer("b"),
            pull("a"),
            offer("a"),
            pull("b"),
            pull("a"),
        ];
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
                offer("a"),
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
                held_closes: BTreeSet::new()
            })
        );
    }

    #[test]
    fn pending_opening_freezes_exact_existing_cohort() {
        let local = vec![pull("b"), offer("a"), pull("a"), offer("b")];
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
            Ok(CrossJOpeningProposalSelection::Selected(local))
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
                held_closes: BTreeSet::new()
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
            data: object([
                ("crossJurisdiction", object([("orderId", string("a"))])),
                ("crossJurisdictionRoute", invalid_route),
            ]),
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
