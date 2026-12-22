use crate::j_claims::{JClaimDecision, canonical_claim_tx, decide_claim};
use crate::tx::apply_types::MutationDecision;
use crate::{
    AccountRejection, AccountReplica, JEventClaimTx, Side, TransitionError, ValidationRejection,
};

use super::finality::{apply_finalized_events, skipped_settlement_token};

pub(crate) fn apply_j_event_claim(
    replica: &mut AccountReplica,
    tx: &JEventClaimTx,
    proposer: Side,
) -> Result<MutationDecision, TransitionError> {
    let applied = |message: &str| Ok(MutationDecision::applied(vec![message.to_owned()]));
    let j_height = tx.j_height;
    if canonical_claim_tx(tx.clone())? != *tx {
        return Ok(MutationDecision::rejected(AccountRejection::Validation(
            ValidationRejection::JEventClaimNotCanonical { j_height },
        )));
    }
    match decide_claim(replica.state(), tx, proposer == Side::Left)? {
        JClaimDecision::Conflict(rejection) => {
            return Ok(MutationDecision::rejected(AccountRejection::Validation(
                rejection,
            )));
        }
        JClaimDecision::Stale => return applied("ℹ️ j_event_claim stale"),
        JClaimDecision::Idempotent => return applied("ℹ️ j_event_claim idempotent"),
        JClaimDecision::Pending(claim) => {
            replica.state_mut().put_pending_j_claim(j_height, claim)?;
            return applied("📥 J-event claim retained until the other side agrees");
        }
        JClaimDecision::Finalized => {}
    }
    if let Some(token_id) = skipped_settlement_token(replica, &tx.events)? {
        return Ok(MutationDecision::rejected(
            AccountRejection::JClaimSkipsSettlement { j_height, token_id },
        ));
    }
    let finalized = apply_finalized_events(replica, &tx.events, j_height)?;
    replica.state_mut().prune_j_claims_through(j_height)?;
    let message = if finalized.unadmitted == 0 {
        "✅ J-event claim finalized bilaterally".into()
    } else {
        format!(
            "✅ J-event claim finalized bilaterally; unadmitted asset rows excluded: {}",
            finalized.unadmitted
        )
    };
    Ok(MutationDecision::with_outputs_and_effects(
        vec![message],
        vec![finalized.output],
        finalized.consensus_effects,
    ))
}
