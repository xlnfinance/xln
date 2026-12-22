//! Parity: `core/account/j-claims/pending.ts`.

use xln_rscore_protocol::CanonicalValue;

use super::events::{MAX_SAFE_INTEGER, canonical_events, canonical_events_hash, j_error};
use super::types::JEventClaimTx;
use crate::state::identity::render_hex;
use crate::{AccountState, Side, StateError, ValidationRejection};

/// What one side saw at a jurisdiction height, kept until the other side claims the same.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingJClaim {
    pub claimed_by_left: bool,
    pub j_block_hash: [u8; 32],
    pub events_hash: [u8; 32],
}

impl PendingJClaim {
    pub fn canonical(&self) -> CanonicalValue {
        CanonicalValue::Object(vec![
            (
                "claimedByLeft".into(),
                CanonicalValue::Bool(self.claimed_by_left),
            ),
            (
                "jBlockHash".into(),
                CanonicalValue::String(render_hex(&self.j_block_hash)),
            ),
            (
                "eventsHash".into(),
                CanonicalValue::String(render_hex(&self.events_hash)),
            ),
        ])
    }

    fn same_observation(&self, other: &Self) -> bool {
        self.j_block_hash == other.j_block_hash && self.events_hash == other.events_hash
    }
}

pub(crate) enum JClaimDecision {
    /// Not above the finalized height.
    Stale,
    /// This side already claimed the same observation.
    Idempotent,
    /// First claim at this height: keep it until the other side agrees.
    Pending(PendingJClaim),
    /// The other side already claimed the same observation: apply its events.
    Finalized,
    Conflict(ValidationRejection),
}

/// The one spelling of a claim: events in canonical order.
pub fn canonical_claim_tx(tx: JEventClaimTx) -> Result<JEventClaimTx, StateError> {
    if tx.j_height == 0 || tx.j_height > MAX_SAFE_INTEGER {
        return Err(j_error(format!(
            "ACCOUNT_J_CLAIM_HEIGHT_INVALID:{}",
            tx.j_height
        )));
    }
    Ok(JEventClaimTx {
        events: canonical_events(&tx.events)?,
        ..tx
    })
}

fn claim_of(tx: &JEventClaimTx, claimed_by_left: bool) -> Result<PendingJClaim, StateError> {
    Ok(PendingJClaim {
        claimed_by_left,
        j_block_hash: tx.j_block_hash,
        events_hash: canonical_events_hash(&tx.events)?,
    })
}

/// Decide one canonical claim against the Account. Changes nothing.
pub(crate) fn decide_claim(
    state: &AccountState,
    tx: &JEventClaimTx,
    by_left: bool,
) -> Result<JClaimDecision, StateError> {
    if tx.j_height <= state.last_finalized_j_height() {
        return Ok(JClaimDecision::Stale);
    }
    let claim = claim_of(tx, by_left)?;
    let Some(pending) = state.pending_j_claim(tx.j_height) else {
        return Ok(JClaimDecision::Pending(claim));
    };
    if !pending.same_observation(&claim) {
        return Ok(JClaimDecision::Conflict(
            ValidationRejection::JEventClaimConflict {
                side: if pending.claimed_by_left {
                    Side::Left
                } else {
                    Side::Right
                },
                j_height: tx.j_height,
            },
        ));
    }
    Ok(if pending.claimed_by_left == by_left {
        JClaimDecision::Idempotent
    } else {
        JClaimDecision::Finalized
    })
}

pub(crate) enum LocalClaimPlan {
    Admit,
    Duplicate,
    Conflict(ValidationRejection),
}

/// Admit one canonical claim of this side to its own mempool.
///
/// An exact repeat, committed or queued, is skipped. A claim that disagrees
/// with committed or queued evidence is rejected alone: an observation never
/// stops the Account.
pub(crate) fn plan_local_claim<'a>(
    state: &AccountState,
    queued: impl IntoIterator<Item = &'a JEventClaimTx>,
    tx: &JEventClaimTx,
    owner_side: Side,
) -> Result<LocalClaimPlan, StateError> {
    let by_left = owner_side == Side::Left;
    match decide_claim(state, tx, by_left)? {
        JClaimDecision::Conflict(rejection) => return Ok(LocalClaimPlan::Conflict(rejection)),
        JClaimDecision::Stale | JClaimDecision::Idempotent => return Ok(LocalClaimPlan::Duplicate),
        JClaimDecision::Pending(_) | JClaimDecision::Finalized => {}
    }
    let Some(earlier) = queued.into_iter().find(|row| row.j_height == tx.j_height) else {
        return Ok(LocalClaimPlan::Admit);
    };
    let earlier = claim_of(&canonical_claim_tx(earlier.clone())?, by_left)?;
    Ok(if earlier.same_observation(&claim_of(tx, by_left)?) {
        LocalClaimPlan::Duplicate
    } else {
        LocalClaimPlan::Conflict(ValidationRejection::JEventClaimQueuedConflict {
            j_height: tx.j_height,
        })
    })
}
