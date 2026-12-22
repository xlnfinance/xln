//! Parity target: `core/account/tx/handlers/swap/resolve/validation.ts`.
//!
//! The live offer first, then the shape of the fill, then its economics: the
//! resolving counterparty may never pick the price its own claim is checked
//! against.

use num_bigint::BigInt;

use super::types::{SwapResolveTx, ValidatedSwapResolve};
use crate::Side;
use crate::error::ValidationRejection;
use crate::state::AccountState;
use crate::state::delta::uint_max;
use crate::swap::market::SwapMarketPolicy;
use crate::swap::net_authorization::{SwapNetAuthorization, assert_fill_authorization};
use crate::swap::offer::SwapOffer;

fn rejected(code: &'static str) -> ValidationRejection {
    ValidationRejection::SwapResolve { code }
}

fn find_resting_offer<'a>(
    state: &'a AccountState,
    tx: &SwapResolveTx<'_>,
    proposer: Side,
) -> Result<&'a SwapOffer, ValidationRejection> {
    let Some(offer) = state.swap_offer(tx.offer_id) else {
        return Err(ValidationRejection::SwapOfferNotFound {
            offer_id: tx.offer_id.to_owned(),
        });
    };
    // A cross-j offer settles only through its pull, so a resolve can never strand the sibling leg.
    if offer.cross_jurisdiction().is_some() {
        return Err(rejected("SWAP_RESOLVE_CROSS_J_OFFER"));
    }
    if (proposer == Side::Left) == offer.maker_is_left() {
        return Err(rejected("SWAP_RESOLVE_ONLY_COUNTERPARTY"));
    }
    // A fill computed for one remainder must never land on another one.
    if tx.give_token_id != offer.give_token_id()
        || tx.want_token_id != offer.want_token_id()
        || tx.expected_resting_give_amount != offer.give_amount()
    {
        return Err(rejected("SWAP_RESOLVE_RESTING_TERMS_MISMATCH"));
    }
    Ok(offer)
}

/// A resolve is a fill of two positive amounts, or a cancellation that moves
/// nothing. Returns whether it is a fill.
fn validate_shape(tx: &SwapResolveTx<'_>) -> Result<bool, ValidationRejection> {
    let zero = BigInt::from(0);
    let is_fill = tx.give_amount > &zero && tx.want_amount > &zero;
    if !is_fill && (tx.give_amount != &zero || tx.want_amount != &zero) {
        return Err(rejected("SWAP_RESOLVE_FILL_AMOUNTS_NOT_POSITIVE"));
    }
    if !is_fill && !tx.cancel_remainder {
        return Err(rejected("SWAP_RESOLVE_EMPTY_FILL_KEEPS_OFFER"));
    }
    if tx.fee_amount < &zero {
        return Err(rejected("SWAP_RESOLVE_FEE_NEGATIVE"));
    }
    if !is_fill && tx.fee_amount > &zero {
        return Err(rejected("SWAP_RESOLVE_FEE_WITHOUT_FILL"));
    }
    Ok(is_fill)
}

fn validate_fill(
    policy: &SwapMarketPolicy,
    tx: &SwapResolveTx<'_>,
    offer: &SwapOffer,
) -> Result<(), ValidationRejection> {
    let maximum = uint_max(256);
    if tx.give_amount > &maximum {
        return Err(rejected("SWAP_RESOLVE_FILLED_GIVE_OUT_OF_BOUNDS"));
    }
    if tx.want_amount > &maximum {
        return Err(rejected("SWAP_RESOLVE_FILLED_WANT_OUT_OF_BOUNDS"));
    }
    if tx.give_amount > offer.give_amount() {
        return Err(rejected("SWAP_RESOLVE_FILL_EXCEEDS_OFFER"));
    }
    if tx.want_amount * offer.give_amount() < tx.give_amount * offer.want_amount() {
        return Err(rejected("SWAP_RESOLVE_MAKER_LIMIT_PRICE"));
    }
    validate_time_in_force(policy, tx, offer)
}

/// The maker's signed immediate-execution terms also bind the counterparty.
fn validate_time_in_force(
    policy: &SwapMarketPolicy,
    tx: &SwapResolveTx<'_>,
    offer: &SwapOffer,
) -> Result<(), ValidationRejection> {
    // Full execution is the base leg; price improvement can leave quote unspent.
    let full_fill = if policy.derive_side(offer.give_token_id(), offer.want_token_id()) == 1 {
        tx.give_amount == offer.give_amount()
    } else {
        tx.want_amount == offer.want_amount()
    };
    if offer.time_in_force() == Some(1) && !full_fill && !tx.cancel_remainder {
        return Err(rejected("SWAP_RESOLVE_IOC_REMAINDER_NOT_CANCELLED"));
    }
    if offer.time_in_force() == Some(2) && !full_fill {
        return Err(rejected("SWAP_RESOLVE_FOK_PARTIAL_FILL"));
    }
    Ok(())
}

pub(crate) fn validate_swap_resolve(
    policy: &SwapMarketPolicy,
    state: &AccountState,
    tx: &SwapResolveTx<'_>,
    proposer: Side,
) -> Result<ValidatedSwapResolve, ValidationRejection> {
    let offer = find_resting_offer(state, tx, proposer)?;
    if validate_shape(tx)? {
        validate_fill(policy, tx, offer)?;
    }
    assert_fill_authorization(
        offer.give_amount(),
        offer.want_amount(),
        &SwapNetAuthorization {
            max_fee: offer.max_fee().clone(),
            min_net_receive: offer.min_net_receive().clone(),
        },
        tx.give_amount,
        tx.want_amount,
        tx.fee_amount,
        tx.cancel_remainder,
    )
    .map_err(|error| ValidationRejection::SwapNetAuthorization { code: error.code() })?;
    Ok(ValidatedSwapResolve {
        offer: offer.clone(),
        cancel_remainder: tx.cancel_remainder,
        filled_give: tx.give_amount.clone(),
        filled_want: tx.want_amount.clone(),
        fee_amount: tx.fee_amount.clone(),
    })
}
