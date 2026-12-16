//! RAM-only Runtime projection for cross-J opening cohort selection.
//!
//! Touched Entity slots are removed from the live Runtime maps while a frame
//! is applied. Callers therefore provide the current staged slots separately;
//! those always win over any same-key live slot. Nothing in this module is a
//! wire, WAL, checkpoint, or committed-state representation.

use std::collections::{BTreeMap, BTreeSet};

use num_bigint::BigInt;
use xln_rscore_batch::ResidentCrossJOpeningAccountView;
use xln_rscore_engine::{Side, TokenId};
use xln_rscore_entity_kernel::{
    CrossJOpeningLeg, CrossJOpeningRoom, CrossJOpeningSiblingEntityView, EntityCanonicalCollection,
    ResidentEntityError, can_propose_beside_waiting_legs, cross_j_opening_account_ids,
    select_cross_j_opening_proposal,
};

use super::apply::has_pending_local_j_event;
use super::{RuntimeEntityKey, RuntimeEntityReplica, RuntimeEntityState, RuntimeMachineError};

/// One borrowed live Entity slot. This adapter lets `apply.rs` pass its private
/// staged-slot type without exposing or duplicating that type here.
pub struct CrossJOpeningRuntimeSlot<'a> {
    pub key: &'a RuntimeEntityKey,
    pub state: &'a RuntimeEntityState,
    pub replica: &'a mut RuntimeEntityReplica,
}

impl<'a> CrossJOpeningRuntimeSlot<'a> {
    pub fn new(
        key: &'a RuntimeEntityKey,
        state: &'a RuntimeEntityState,
        replica: &'a mut RuntimeEntityReplica,
    ) -> Self {
        Self {
            key,
            state,
            replica,
        }
    }
}

fn account_id(value: &str) -> Result<xln_rscore_batch::AccountId, RuntimeMachineError> {
    let body = value.strip_prefix("0x").ok_or_else(|| {
        RuntimeMachineError::EntityStateMap(format!("CROSS_J_SIBLING_ACCOUNT_ID_INVALID:{value}"))
    })?;
    if body.len() != 64 || !body.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(RuntimeMachineError::EntityStateMap(format!(
            "CROSS_J_SIBLING_ACCOUNT_ID_INVALID:{value}"
        )));
    }
    let mut bytes = [0_u8; 32];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&body[index * 2..index * 2 + 2], 16).map_err(|_| {
            RuntimeMachineError::EntityStateMap(format!(
                "CROSS_J_SIBLING_ACCOUNT_ID_INVALID:{value}"
            ))
        })?;
    }
    Ok(xln_rscore_batch::AccountId::from_bytes(bytes))
}

fn opening_account_ids(
    state: &RuntimeEntityState,
) -> Result<Vec<xln_rscore_batch::AccountId>, RuntimeMachineError> {
    cross_j_opening_account_ids(&state.entity)
        .map_err(RuntimeMachineError::EntityFinancial)?
        .into_iter()
        .map(|account| account_id(&account))
        .collect()
}

fn collect_one(
    source: CrossJOpeningRuntimeSlot<'_>,
) -> Result<CrossJOpeningSiblingEntityView, RuntimeMachineError> {
    if source.key.entity_id != source.replica.entity_id
        || source.key.signer_id != source.replica.signer_id
        || source.state.entity.entity_id != render_entity_id(&source.key.entity_id)
    {
        return Err(RuntimeMachineError::EntityStateMap(
            "CROSS_J_SIBLING_SLOT_IDENTITY_MISMATCH".into(),
        ));
    }
    let mut view = CrossJOpeningSiblingEntityView {
        entity_id: source.state.entity.entity_id.to_ascii_lowercase(),
        signer_id: source.replica.signer_id.clone(),
        routes: source.state.entity.cross_jurisdiction_swaps.clone(),
        ..Default::default()
    };
    if view.routes.as_ref().is_none_or(|routes| routes.is_empty()) {
        return Ok(view);
    }

    let requests = opening_account_ids(source.state)?
        .into_iter()
        .map(|account| (account, Vec::new()))
        .collect();
    view.accounts = source
        .replica
        .accounts
        .cross_j_opening_account_views(requests)?;
    view.has_pending_j_event = has_pending_local_j_event(
        source.replica.replica_metadata(),
        source.state.entity.last_finalized_j_height,
    )
    .map_err(|error| {
        RuntimeMachineError::ReplicaMetadata(format!("J_PREFIX_HISTORY_DECODE:{error}"))
    })?;
    Ok(view)
}

/// Collect the exact transient sibling view with staged-first precedence.
/// Live slots are read only when the same Entity key is untouched in the
/// current Runtime frame.
pub fn collect_cross_j_opening_sibling_views<'staged, 'live>(
    staged: impl IntoIterator<Item = CrossJOpeningRuntimeSlot<'staged>>,
    live: impl IntoIterator<Item = CrossJOpeningRuntimeSlot<'live>>,
) -> Result<Vec<CrossJOpeningSiblingEntityView>, RuntimeMachineError> {
    let mut views = BTreeMap::new();
    for source in staged {
        let key = source.key.clone();
        if views.insert(key, collect_one(source)?).is_some() {
            return Err(RuntimeMachineError::EntityStateMap(
                "CROSS_J_SIBLING_STAGED_SLOT_DUPLICATE".into(),
            ));
        }
    }
    for source in live {
        if views.contains_key(source.key) {
            continue;
        }
        views.insert(source.key.clone(), collect_one(source)?);
    }
    Ok(views.into_values().collect())
}

fn queued_accounts(
    replica: &mut RuntimeEntityReplica,
) -> Result<Vec<ResidentCrossJOpeningAccountView>, RuntimeMachineError> {
    let queued = replica.accounts.proposable_account_ids()?;
    let requests = queued.into_iter().map(|account| (account, Vec::new()));
    Ok(replica
        .accounts
        .cross_j_opening_account_views(requests.collect())?)
}

/// TS `hasProposableAccount`: waking for a leg that cannot go yet would write
/// empty Entity frames until the order expires.
fn has_work(
    entity_id: &[u8; 32],
    routes: Option<&EntityCanonicalCollection>,
    queued: &[ResidentCrossJOpeningAccountView],
    siblings: &[CrossJOpeningSiblingEntityView],
) -> Result<bool, RuntimeMachineError> {
    let entity_id = render_entity_id(entity_id);
    for view in queued {
        let selection = select_cross_j_opening_proposal(&entity_id, routes, view, siblings)
            .map_err(ResidentEntityError::from)?;
        if can_propose_beside_waiting_legs(&selection, view) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn has_account_work(
    state: &RuntimeEntityState,
    replica: &mut RuntimeEntityReplica,
    siblings: &[CrossJOpeningSiblingEntityView],
) -> Result<bool, RuntimeMachineError> {
    let queued = queued_accounts(replica)?;
    let routes = state.entity.cross_jurisdiction_swaps.as_ref();
    has_work(&replica.entity_id, routes, &queued, siblings)
}

/// What one Entity shows to the readiness rule.
pub(crate) struct AccountWorkView {
    pub key: RuntimeEntityKey,
    queued: Vec<ResidentCrossJOpeningAccountView>,
    openings: CrossJOpeningSiblingEntityView,
}

impl AccountWorkView {
    pub fn read(slot: CrossJOpeningRuntimeSlot<'_>) -> Result<Self, RuntimeMachineError> {
        Ok(Self {
            key: slot.key.clone(),
            queued: queued_accounts(slot.replica)?,
            openings: collect_one(slot)?,
        })
    }
}

/// The Entities whose Accounts can propose now. `unpublished` are legs of an
/// atomic pair whose new state is not visible yet. Sibling views read every
/// open route, so they are collected only when some Account has queued work.
pub(crate) fn entities_with_account_work<'a>(
    slots: impl IntoIterator<Item = CrossJOpeningRuntimeSlot<'a>>,
    unpublished: &[AccountWorkView],
) -> Result<BTreeSet<RuntimeEntityKey>, RuntimeMachineError> {
    let slots = slots.into_iter().collect::<Vec<_>>();
    let mut queued = unpublished.iter().any(|view| !view.queued.is_empty());
    for slot in &slots {
        queued |= slot.replica.accounts.has_proposable_accounts()?;
    }
    if !queued {
        return Ok(BTreeSet::new());
    }
    let published = slots
        .into_iter()
        .map(AccountWorkView::read)
        .collect::<Result<Vec<_>, _>>()?;
    let views = || published.iter().chain(unpublished);
    let siblings = views()
        .map(|view| view.openings.clone())
        .collect::<Vec<_>>();
    let mut ready = BTreeSet::new();
    for view in views() {
        if has_work(
            &view.key.entity_id,
            view.openings.routes.as_ref(),
            &view.queued,
            &siblings,
        )? {
            ready.insert(view.key.clone());
        }
    }
    Ok(ready)
}

/// Add what one Hub's Accounts can still lock for `legs`. An unknown Account adds no room.
pub fn collect_cross_j_opening_room(
    source: CrossJOpeningRuntimeSlot<'_>,
    legs: impl IntoIterator<Item = CrossJOpeningLeg>,
    room: &mut CrossJOpeningRoom,
) -> Result<(), RuntimeMachineError> {
    let mut rows = Vec::new();
    let mut requests = BTreeMap::<_, BTreeSet<(TokenId, Side)>>::new();
    for leg in legs {
        if !source
            .state
            .entity
            .known_accounts
            .contains(&leg.peer_entity_id)
        {
            continue;
        }
        let account = account_id(&leg.peer_entity_id)?;
        let token = TokenId::new(leg.token_id)
            .map_err(|error| RuntimeMachineError::EntityStateMap(error.to_string()))?;
        let other = if leg.payer_entity_id == leg.peer_entity_id {
            &source.state.entity.entity_id
        } else {
            &leg.peer_entity_id
        };
        let payer = if leg.payer_entity_id < *other {
            Side::Left
        } else {
            Side::Right
        };
        requests.entry(account).or_default().insert((token, payer));
        rows.push((leg, account, (token, payer)));
    }
    let available: BTreeMap<_, BTreeMap<(TokenId, Side), BigInt>> = source
        .replica
        .accounts
        .cross_j_opening_room(requests.into_iter().collect())?
        .into_iter()
        .collect();
    room.extend(rows.into_iter().filter_map(|(leg, account, key)| {
        let amount = available.get(&account)?.get(&key)?.clone();
        Some((leg, amount))
    }));
    Ok(())
}

fn render_entity_id(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(66);
    output.push_str("0x");
    for byte in bytes {
        output.push(HEX[usize::from(byte >> 4)] as char);
        output.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::super::types::EntityPendingWork;
    use super::*;

    #[test]
    fn entity_id_rendering_is_canonical_lowercase_hex() {
        assert_eq!(
            render_entity_id(&[0xab; 32]),
            format!("0x{}", "ab".repeat(32))
        );
    }

    #[test]
    fn staged_slot_wins_before_invalid_same_key_live_fallback() -> Result<(), RuntimeMachineError> {
        let mut staged_runtime = super::super::tests::replica(super::super::RuntimeLimits::hlt())?;
        let mut live_runtime = super::super::tests::replica(super::super::RuntimeLimits::hlt())?;
        let staged_key = staged_runtime
            .state
            .e_replicas
            .keys()
            .next()
            .expect("staged key")
            .clone();
        let live_key = live_runtime
            .state
            .e_replicas
            .keys()
            .next()
            .expect("live key")
            .clone();
        live_runtime
            .e_replicas
            .get_mut(&live_key)
            .expect("live replica")
            .signer_id = "invalid-if-read".into();

        let views = collect_cross_j_opening_sibling_views(
            [CrossJOpeningRuntimeSlot::new(
                &staged_key,
                staged_runtime
                    .state
                    .e_replicas
                    .get(&staged_key)
                    .expect("staged state"),
                staged_runtime
                    .e_replicas
                    .get_mut(&staged_key)
                    .expect("staged replica"),
            )],
            [CrossJOpeningRuntimeSlot::new(
                &live_key,
                live_runtime
                    .state
                    .e_replicas
                    .get(&live_key)
                    .expect("live state"),
                live_runtime
                    .e_replicas
                    .get_mut(&live_key)
                    .expect("live replica"),
            )],
        )?;
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].signer_id, staged_key.signer_id);
        assert!(
            views[0]
                .accounts
                .iter()
                .all(|account| account.mempool.is_empty())
        );
        Ok(())
    }

    #[test]
    fn future_entity_mempool_registration_is_not_projected() -> Result<(), RuntimeMachineError> {
        let mut runtime = super::super::tests::replica(super::super::RuntimeLimits::hlt())?;
        let key = runtime
            .state
            .e_replicas
            .keys()
            .next()
            .expect("entity key")
            .clone();
        let register = xln_rscore_entity_kernel::CanonicalEntityTx::from_frame_projection(
            xln_rscore_entity_kernel::EntityTxKind::RegisterCrossJurisdictionSwap,
            xln_rscore_protocol::CanonicalValue::Object(vec![(
                "route".into(),
                xln_rscore_protocol::CanonicalValue::Object(Vec::new()),
            )]),
        )
        .expect("future registration");
        runtime
            .e_replicas
            .get_mut(&key)
            .expect("entity replica")
            .entity_mempool
            .push_back(EntityPendingWork::Projected(register));

        let views = collect_cross_j_opening_sibling_views(
            std::iter::empty(),
            [CrossJOpeningRuntimeSlot::new(
                &key,
                runtime.state.e_replicas.get(&key).expect("entity state"),
                runtime.e_replicas.get_mut(&key).expect("entity replica"),
            )],
        )?;
        assert!(
            views[0]
                .accounts
                .iter()
                .all(|account| account.mempool.is_empty())
        );
        Ok(())
    }

    #[test]
    fn zero_committed_routes_skips_all_account_reads() -> Result<(), RuntimeMachineError> {
        let mut runtime = super::super::tests::replica(super::super::RuntimeLimits::hlt())?;
        let key = runtime
            .state
            .e_replicas
            .keys()
            .next()
            .expect("entity key")
            .clone();
        runtime
            .state
            .e_replicas
            .get_mut(&key)
            .expect("entity state")
            .entity
            .known_accounts
            .insert("invalid-if-account-ids-are-read".into());

        let views = collect_cross_j_opening_sibling_views(
            std::iter::empty(),
            [CrossJOpeningRuntimeSlot::new(
                &key,
                runtime.state.e_replicas.get(&key).expect("entity state"),
                runtime.e_replicas.get_mut(&key).expect("entity replica"),
            )],
        )?;

        assert_eq!(views.len(), 1);
        assert!(views[0].accounts.is_empty());
        Ok(())
    }
}
