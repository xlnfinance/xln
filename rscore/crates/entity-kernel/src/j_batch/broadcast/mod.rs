//! Routing for TS queueLocalJBatchBroadcast and the optional reveal request
//! from disputeFinalize. A local disputeStart instead addresses the leader.

use crate::{
    CanonicalEntityTx, EntityFrameAuthority, EntityKernelError, EntityStateSlice, EntityTxKind,
    LocalEntityOutput, LocalEntityOutputTx,
};
use xln_rscore_protocol::CanonicalValue;

/// TS `automaticBroadcast`: the send that the Entity asks for by itself. It leaves every ordinary
/// operation that the person has not signed.
pub(crate) fn automatic() -> Result<CanonicalEntityTx, EntityKernelError> {
    CanonicalEntityTx::from_frame_projection(
        EntityTxKind::JBroadcast,
        CanonicalValue::Object(vec![("automatic".into(), CanonicalValue::Bool(true))]),
    )
    .map_err(|error| EntityKernelError::local("j_broadcast", error.to_string()))
}

/// TS `isExplicitBroadcast`: signed by the person, or asked for by a Hub for its own rebalancing.
pub(crate) fn is_explicit(tx: &crate::LocalEntityTx) -> bool {
    matches!(
        tx,
        crate::LocalEntityTx::Control(crate::LocalEntityControlTx::JBroadcast {
            automatic: false,
            ..
        })
    )
}

pub(crate) fn is_manual(tx: &crate::LocalEntityTx) -> bool {
    matches!(
        tx,
        crate::LocalEntityTx::Control(crate::LocalEntityControlTx::JBroadcast { .. })
    )
}

/// TS assertEntityJBroadcastOrder applies to each transaction list, including
/// approved commands and Runtime outputs, never to concatenated wrappers.
pub(crate) fn validate_order(flags: impl Iterator<Item = bool>) -> Result<bool, EntityKernelError> {
    let mut seen = false;
    let mut followed = false;
    for broadcast in flags {
        if broadcast && seen {
            return Err(EntityKernelError::rejected(
                "j_broadcast",
                "ENTITY_J_BROADCAST_DUPLICATE",
            ));
        }
        followed |= seen;
        seen |= broadcast;
    }
    if followed {
        return Err(EntityKernelError::rejected(
            "j_broadcast",
            "ENTITY_J_BROADCAST_MUST_BE_LAST",
        ));
    }
    Ok(seen)
}

#[derive(Clone, Copy)]
pub(crate) enum Request {
    Batch,
    DeferredFinalize,
}

pub(crate) fn is_self_broadcast(output: &LocalEntityOutput, owner: &str) -> bool {
    output.entity_id.eq_ignore_ascii_case(owner)
        && matches!(
            output.entity_txs.as_slice(),
            [LocalEntityOutputTx::Projected(tx)] if tx.kind == EntityTxKind::JBroadcast
        )
}

/// Bind only requests originating in handlers that address validators[0].
/// An explicit recipient survives the later proposer binding in Resident.
pub(crate) fn append(
    state: &mut EntityStateSlice,
    authority: Option<&EntityFrameAuthority>,
    source: Request,
    candidates: impl IntoIterator<Item = LocalEntityOutput>,
    outputs: &mut Vec<LocalEntityOutput>,
) -> Result<(), EntityKernelError> {
    for mut output in candidates {
        if is_self_broadcast(&output, &state.entity_id) {
            let first = authority
                .and_then(|board| board.config.validators.first())
                .filter(|signer| !signer.trim().is_empty());
            let Some(first) = first else {
                if matches!(source, Request::DeferredFinalize) {
                    continue;
                }
                return Err(EntityKernelError::local(
                    "j_broadcast",
                    "J_BATCH_AUTO_BROADCAST_SIGNER_MISSING",
                ));
            };
            if let Some(lane) = state.j_batch_state.as_mut()
                && lane.sent_batch.is_some()
            {
                lane.auto_broadcast_draft |= crate::local_control::has_automatic_work(lane);
                continue;
            }
            output.target_signer_id = Some(first.clone());
        }
        outputs.push(output);
    }
    Ok(())
}

/// TS filterEntityFrameBroadcastContinuations. Only a standalone self request
/// is shared. Keep the first recipient and preserve every other output in order.
pub(crate) fn retain_first(
    outputs: &mut Vec<LocalEntityOutput>,
    owner: &str,
    manual_broadcast_in_input: bool,
) {
    let mut owned = manual_broadcast_in_input;
    outputs
        .retain(|output| !is_self_broadcast(output, owner) || !std::mem::replace(&mut owned, true));
}
