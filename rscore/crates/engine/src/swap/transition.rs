//! swap_offer: admission, quantization, hold, resting row.

use num_bigint::BigInt;

use super::market::SwapMarketPolicy;
use super::market::lot_scale;
use super::net_authorization::{SwapNetAuthorization, assert_offer_authorization, requantize};
use super::offer::{MAX_ACCOUNT_SAME_J_SWAP_OFFERS, SwapOffer, is_canonical_offer_id};
use super::quantization::{PreparedSwapOrder, prepare_swap_order, quote_amount_at_price};
use crate::state::delta::uint_max;
use crate::tx::apply_types::MutationDecision;
use crate::{
    AccountOutput, AccountRejection, AccountReplica, Side, TokenId, TransitionError,
    ValidationRejection,
};

const MAX_TOKEN_DECIMALS: u32 = 255;

pub(crate) struct SwapOfferTx<'a> {
    pub offer_id: &'a str,
    pub give_token_id: u32,
    pub give_token_decimals: u32,
    pub give_amount: &'a BigInt,
    pub want_token_id: u32,
    pub want_token_decimals: u32,
    pub want_amount: &'a BigInt,
    pub max_fee: &'a BigInt,
    pub min_net_receive: &'a BigInt,
    pub time_in_force: Option<u8>,
    /// Explicit book level signed by the maker, when it carried one.
    pub price_ticks: Option<&'a BigInt>,
}

pub(crate) fn apply_offer(
    replica: &mut AccountReplica,
    policy: &SwapMarketPolicy,
    tx: SwapOfferTx<'_>,
    proposer: Side,
    current_height: u64,
) -> Result<MutationDecision, TransitionError> {
    if policy.is_empty() {
        return Err(TransitionError::SwapMarketPolicyMissing);
    }
    if let Err(reason) = admission(replica, &tx) {
        return Ok(rejected(reason));
    }
    let prepared = match prepare_offer_amounts(policy, &tx) {
        Ok(prepared) => prepared,
        Err(rejection) => return Ok(rejected(rejection)),
    };
    let authorization = match requantize(
        tx.give_amount,
        tx.want_amount,
        &SwapNetAuthorization {
            max_fee: tx.max_fee.clone(),
            min_net_receive: tx.min_net_receive.clone(),
        },
        &prepared.effective_give,
        &prepared.effective_want,
    ) {
        Ok(authorization) => authorization,
        Err(error) => {
            return Ok(rejected(ValidationRejection::SwapNetAuthorization {
                code: error.code(),
            }));
        }
    };

    // The maker is the frame proposer, and the give leg is
    // locked now: holds and the resting row are both hashed account state, so
    // validation and commit must run this same mutation.
    let maker_is_left = proposer == Side::Left;
    let token_id = TokenId::new(tx.give_token_id)?;
    let mut delta = replica.state().delta_or_zero(token_id)?;
    let available = delta.perspective(proposer).out_capacity;
    if prepared.effective_give > available {
        return Ok(rejected(refusal(format!(
            "Insufficient capacity: need {}, available {available}",
            prepared.effective_give
        ))));
    }
    // Every open order of the maker keeps the room it needs to receive.
    let want_token = TokenId::new(tx.want_token_id)?;
    let receiving = replica.state().delta_or_zero(want_token)?;
    let mut room = receiving.perspective(proposer).in_capacity;
    for open in replica.state().swap_offers() {
        if open.maker_is_left() == maker_is_left && open.want_token_id() == tx.want_token_id {
            room -= open.want_amount();
        }
    }
    let room = room.max(BigInt::from(0));
    if prepared.effective_want > room {
        return Ok(rejected(refusal(format!(
            "Insufficient receive capacity for wantToken {}: need {}, available {room}",
            tx.want_token_id, prepared.effective_want
        ))));
    }
    if let Err(rejection) = delta.add_hold(proposer, &prepared.effective_give) {
        return Ok(rejected(rejection));
    }
    replica.state_mut().put_delta(delta)?;
    // A same-j proof indexes both tokens before any fill has occurred.
    if replica.state().delta(want_token).is_none() {
        replica.state_mut().put_delta(receiving)?;
    }

    let identity = replica.state().identity().clone();
    let offer = SwapOffer::new(
        tx.offer_id.to_owned(),
        tx.give_token_id,
        tx.give_token_decimals,
        prepared.effective_give.clone(),
        tx.want_token_id,
        tx.want_token_decimals,
        prepared.effective_want.clone(),
        authorization.max_fee,
        authorization.min_net_receive,
        prepared.price_ticks.clone(),
        tx.time_in_force,
        maker_is_left,
        current_height,
    );
    let events = vec![format!(
        "📊 Swap offer created: {}... give {} token{} for {} token{}",
        crate::state::identity::js_prefix(tx.offer_id, 8),
        prepared.effective_give,
        tx.give_token_id,
        prepared.effective_want,
        tx.want_token_id,
    )];
    let outputs = vec![AccountOutput::SwapOfferUpsert {
        offer: Box::new(offer.snapshot(
            identity.left().as_hex(),
            identity.entity(Side::Right).as_hex(),
        )),
    }];
    replica.state_mut().put_swap_offer(offer)?;
    Ok(MutationDecision::with_outputs(events, outputs))
}

/// Parity target: `prepareSwapOfferAmounts`
/// (core/account/tx/handlers/swap/offer/quantization.ts).
///
/// The canonical order preparation supplies the price and the "too small /
/// bad ratio" gate, but NOT the amounts: offer creation aligns the base to the
/// plain lot scale and recomputes the quote at the committed price. The
/// exact-quote-lot multiple belongs to the remainder path alone.
fn prepare_offer_amounts(
    policy: &SwapMarketPolicy,
    tx: &SwapOfferTx<'_>,
) -> Result<PreparedSwapOrder, ValidationRejection> {
    let side = policy.derive_side(tx.give_token_id, tx.want_token_id);
    let (raw_base, base_decimals, quote_decimals) = if side == 1 {
        (
            tx.give_amount,
            tx.give_token_decimals,
            tx.want_token_decimals,
        )
    } else {
        (
            tx.want_amount,
            tx.want_token_decimals,
            tx.give_token_decimals,
        )
    };
    let lot = lot_scale(base_decimals);
    if raw_base < &lot {
        return Err(ValidationRejection::SwapOfferLotSize { lot: lot.clone() });
    }
    let (base_token_id, quote_token_id) = policy.canonical_pair(tx.give_token_id, tx.want_token_id);
    let step = BigInt::from(
        policy
            .price_step_ticks(base_token_id, quote_token_id, base_decimals, quote_decimals)
            .max(1),
    );
    let Some(canonical) = prepare_swap_order(
        policy,
        tx.give_token_id,
        tx.want_token_id,
        tx.give_amount,
        tx.want_amount,
        tx.give_token_decimals,
        tx.want_token_decimals,
    ) else {
        return Err(ValidationRejection::SwapOfferQuantization);
    };
    // An explicit tick is the signed user intent and owns the final book level,
    // as long as it is aligned to the step and within one step of the
    // deterministic price.
    let price_ticks = match tx.price_ticks {
        None => canonical.price_ticks,
        Some(input) => {
            if input <= &BigInt::from(0) {
                return Err(refusal(format!("Invalid explicit priceTicks: {input}")));
            }
            if &((input / &step) * &step) != input {
                return Err(refusal(format!(
                    "Explicit priceTicks must align to step {step} (got {input})"
                )));
            }
            let drift = if input > &canonical.price_ticks {
                input - &canonical.price_ticks
            } else {
                &canonical.price_ticks - input
            };
            if drift > step {
                return Err(refusal(format!(
                    "Price mismatch after deterministic quantization: expected {}, got {input} \
                     (drift {drift} > step {step})",
                    canonical.price_ticks
                )));
            }
            input.clone()
        }
    };
    let quantized_base = (raw_base / &lot) * &lot;
    let recomputed_quote =
        quote_amount_at_price(base_decimals, quote_decimals, &quantized_base, &price_ticks);
    let (effective_give, effective_want) = if side == 1 {
        (quantized_base, recomputed_quote)
    } else {
        (recomputed_quote, quantized_base)
    };
    // TypeScript bounds-checks the quantized amounts, not only the raw ones.
    for (name, amount) in [("give", &effective_give), ("want", &effective_want)] {
        if !is_chain_amount(amount) {
            return Err(refusal(format!(
                "Quantized {name}Amount out of bounds: {amount} (min 1, max {})",
                uint_max(256)
            )));
        }
    }
    Ok(PreparedSwapOrder {
        price_ticks,
        effective_give,
        effective_want,
    })
}

/// Whether this Account has a free place for one more offer.
fn offer_place(replica: &AccountReplica, offer_id: &str) -> Result<(), ValidationRejection> {
    let state = replica.state();
    if !is_canonical_offer_id(offer_id) {
        return Err(ValidationRejection::SwapOfferId);
    }
    if crate::tx::handlers::cross_j::is_order_id_live(state, offer_id) {
        return Err(ValidationRejection::SwapOfferExists {
            offer_id: offer_id.to_owned(),
        });
    }
    if state.swap_offer_count() >= MAX_ACCOUNT_SAME_J_SWAP_OFFERS {
        return Err(ValidationRejection::SwapOfferLimit {
            maximum: MAX_ACCOUNT_SAME_J_SWAP_OFFERS,
        });
    }
    Ok(())
}

fn admission(replica: &AccountReplica, tx: &SwapOfferTx<'_>) -> Result<(), ValidationRejection> {
    offer_place(replica, tx.offer_id)?;
    if tx.give_token_decimals > MAX_TOKEN_DECIMALS || tx.want_token_decimals > MAX_TOKEN_DECIMALS {
        return Err(refusal(format!(
            "Invalid token decimals: give={} want={}",
            tx.give_token_decimals, tx.want_token_decimals
        )));
    }
    for (name, amount) in [("give", tx.give_amount), ("want", tx.want_amount)] {
        if !is_chain_amount(amount) {
            return Err(refusal(format!(
                "Invalid {name}Amount: {amount} (min 1, max {})",
                uint_max(256)
            )));
        }
    }
    if tx.max_fee >= tx.want_amount || tx.min_net_receive <= &BigInt::from(0) {
        return Err(ValidationRejection::SwapNetAuthorization {
            code: "SWAP_NET_AUTH_INITIAL_TERMS_INVALID",
        });
    }
    assert_offer_authorization(
        tx.give_amount,
        tx.want_amount,
        &SwapNetAuthorization {
            max_fee: tx.max_fee.clone(),
            min_net_receive: tx.min_net_receive.clone(),
        },
    )
    .map_err(|error| ValidationRejection::SwapNetAuthorization { code: error.code() })?;
    if tx.give_token_id == tx.want_token_id {
        return Err(ValidationRejection::SwapOfferSameToken {
            token_id: tx.give_token_id,
        });
    }
    if let Some(value) = tx.time_in_force.filter(|value| *value > 2) {
        return Err(ValidationRejection::SwapOfferTimeInForce { value });
    }
    Ok(())
}

/// A positive Solidity uint256.
fn is_chain_amount(amount: &BigInt) -> bool {
    amount >= &BigInt::from(1) && amount <= &uint_max(256)
}

/// The refusal text becomes part of the Account leaf, so it follows TypeScript word for word.
fn refusal(message: String) -> ValidationRejection {
    ValidationRejection::AccountTx { message }
}

fn rejected(reason: ValidationRejection) -> MutationDecision {
    MutationDecision::rejected(AccountRejection::Validation(reason))
}
