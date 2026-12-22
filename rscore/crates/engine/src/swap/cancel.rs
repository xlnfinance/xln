//! swap_cancel_request: the maker asks, the counterparty decides.
//!
//! Parity target: `core/account/tx/handlers/swap/lifecycle/cancel.ts`. The Hub
//! ends a same-chain offer with swap_resolve and a cross-chain order with the
//! close of its Pull, so this transition writes no account state and its whole
//! effect is the emitted request event.

use crate::tx::apply_types::MutationDecision;
use crate::{
    AccountOutput, AccountRejection, AccountReplica, Side, TransitionError, ValidationRejection,
};

pub(crate) fn apply_cancel_request(
    replica: &AccountReplica,
    offer_id: &str,
    proposer: Side,
) -> Result<MutationDecision, TransitionError> {
    let state = replica.state();
    // The maker of a cross-chain order is the payer of its source Pull.
    let maker_is_left = match state.swap_offer(offer_id) {
        Some(offer) => Some(offer.maker_is_left()),
        None => crate::tx::handlers::cross_j::live_source_payer(state, offer_id)
            .map(|payer| payer == Side::Left),
    };
    let Some(maker_is_left) = maker_is_left else {
        return Ok(rejected(ValidationRejection::SwapOfferNotFound {
            offer_id: offer_id.to_owned(),
        }));
    };
    // byLeft is the frame proposer, i.e. the caller.
    if (proposer == Side::Left) != maker_is_left {
        return Ok(rejected(ValidationRejection::SwapCancelNotMaker));
    }
    Ok(MutationDecision::with_outputs(
        vec![format!(
            "📨 Swap cancel requested: {}...",
            crate::state::identity::js_prefix(offer_id, 8)
        )],
        vec![AccountOutput::SwapCancelRequest {
            offer_id: offer_id.to_owned(),
        }],
    ))
}

fn rejected(reason: ValidationRejection) -> MutationDecision {
    MutationDecision::rejected(AccountRejection::Validation(reason))
}
