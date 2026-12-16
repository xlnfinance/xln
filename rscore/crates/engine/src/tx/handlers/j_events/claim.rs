use crate::j_claims::{
    AccountJEventClaimAdmissionResult, JClaimStatus, apply_admitted_claim_transition,
    validate_j_event_claim_admission,
};
use crate::tx::apply_types::MutationDecision;
use crate::{AccountRejection, AccountReplica, JEventClaimTx, Side, TransitionError};

use super::finality::{apply_finalized_events, skipped_settlement_token};

pub(crate) fn apply_j_event_claim(
    replica: &mut AccountReplica,
    tx: &JEventClaimTx,
    proposer: Side,
) -> Result<MutationDecision, TransitionError> {
    let identity = replica.state().identity().clone();
    let left = replica.state().carried().left_pending_j_claims.clone();
    let right = replica.state().carried().right_pending_j_claims.clone();
    let finalized_height = replica.state().last_finalized_j_height();
    let admission = match validate_j_event_claim_admission(&identity, &left, &right, tx)? {
        AccountJEventClaimAdmissionResult::Accepted(admission) => admission,
        AccountJEventClaimAdmissionResult::Rejected(rejection) => {
            return Ok(MutationDecision::rejected(AccountRejection::Validation(
                rejection,
            )));
        }
    };
    let finalizes =
        tx.j_height > finalized_height && admission.peer_claimed(proposer == Side::Left);
    if finalizes && let Some(token_id) = skipped_settlement_token(replica, admission.events())? {
        return Ok(MutationDecision::rejected(
            AccountRejection::JClaimSkipsSettlement {
                j_height: tx.j_height,
                token_id,
            },
        ));
    }
    let transition = apply_admitted_claim_transition(
        &left,
        &right,
        finalized_height,
        tx,
        proposer == Side::Left,
        replica.state_mut().j_claim_store_mut(),
        *admission,
    )?;
    replica
        .state_mut()
        .set_j_claim_accumulators(transition.left, transition.right);
    let (message, outputs, consensus_effects) = match transition.status {
        JClaimStatus::Pending => (
            "📥 J-event claim authenticated and retained".to_string(),
            Vec::new(),
            Vec::new(),
        ),
        JClaimStatus::Idempotent => ("ℹ️ j_event_claim idempotent".into(), Vec::new(), Vec::new()),
        JClaimStatus::Stale => ("ℹ️ j_event_claim stale".into(), Vec::new(), Vec::new()),
        JClaimStatus::Finalized => {
            let finalized = apply_finalized_events(replica, &transition.events, tx.j_height)?;
            (
                if finalized.unadmitted == 0 {
                    "✅ J-event claim finalized bilaterally".into()
                } else {
                    format!(
                        "✅ J-event claim finalized bilaterally; unadmitted asset rows excluded: {}",
                        finalized.unadmitted
                    )
                },
                vec![finalized.output],
                finalized.consensus_effects,
            )
        }
    };
    Ok(MutationDecision::with_outputs_and_effects(
        vec![message],
        outputs,
        consensus_effects,
    ))
}
