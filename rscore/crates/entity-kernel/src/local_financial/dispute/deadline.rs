//! Which disputes this Entity closes before their timeout (TS `mayCloseAtOnce`).

use std::collections::{BTreeMap, BTreeSet};

use xln_rscore_batch::ResidentAccountDisputeView;

use super::finalize::{ActiveDispute, select_final_proof};
use crate::{EntityFrameEvent, EntityKernelError};

/// The non-starter closes before T when its newer proof changes the outcome and no
/// Payment or Pull in it may still be revealed.
pub(crate) fn closes_at_once<'a>(
    views: &BTreeMap<String, ResidentAccountDisputeView>,
    due_accounts: impl Iterator<Item = &'a String>,
    now_ms: u64,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<BTreeSet<String>, EntityKernelError> {
    let mut closing = BTreeSet::new();
    for account in due_accounts {
        let Some((dispute, value, transformer)) = views.get(account).and_then(|dispute| {
            let value = dispute.active_dispute.as_ref()?;
            Some((dispute, value, dispute.clause_evaluator?))
        }) else {
            continue;
        };
        let active = ActiveDispute::read(value)?;
        if dispute.status == "dispute_preparing"
            || !active.observed_on_chain
            || now_ms / 1_000 >= active.timeout
            || active.recovery.is_some()
            || active.selected_counter_nonce.is_some()
            || dispute.owner_is_left == active.started_by_left
        {
            continue;
        }
        let Some(proof) = select_final_proof(dispute, &active, account, events)? else {
            continue;
        };
        // The same body without clauses settles equally at the timeout.
        let changes_outcome = proof.uses_counter
            && (proof.body_hash != active.initial_hash || !proof.body.transformers.is_empty());
        if changes_outcome
            && crate::cross_j::proof_body_reveal_deadline(&proof.body, transformer)?.is_none()
        {
            closing.insert(account.clone());
        }
    }
    Ok(closing)
}
