//! Fee authority carried by the maker's signed offer.
//!
//! Parity target: `core/account/swap/swap-net-authorization.ts`. Fee rounds
//! down, required net rounds up, and requantization after a resize subtracts
//! the pro-rata share of the removed give leg.

use num_bigint::BigInt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SwapNetAuthorization {
    pub max_fee: BigInt,
    pub min_net_receive: BigInt,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwapNetAuthorizationError {
    OfferAmount,
    MaxFee,
    MinReceive,
    SumExceedsWant,
    Remainder,
}

impl SwapNetAuthorizationError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::OfferAmount => "SWAP_NET_AUTH_OFFER_AMOUNT_INVALID",
            Self::MaxFee => "SWAP_NET_AUTH_MAX_FEE_INVALID",
            Self::MinReceive => "SWAP_NET_AUTH_MIN_RECEIVE_INVALID",
            Self::SumExceedsWant => "SWAP_NET_AUTH_SUM_EXCEEDS_WANT",
            Self::Remainder => "SWAP_NET_AUTH_REMAINDER_INVALID",
        }
    }
}

fn ceil_divide(numerator: &BigInt, denominator: &BigInt) -> BigInt {
    (numerator + denominator - 1) / denominator
}

pub fn assert_offer_authorization(
    give_amount: &BigInt,
    want_amount: &BigInt,
    authorization: &SwapNetAuthorization,
) -> Result<(), SwapNetAuthorizationError> {
    let zero = BigInt::from(0);
    if give_amount <= &zero || want_amount <= &zero {
        return Err(SwapNetAuthorizationError::OfferAmount);
    }
    if authorization.max_fee < zero || &authorization.max_fee > want_amount {
        return Err(SwapNetAuthorizationError::MaxFee);
    }
    if authorization.min_net_receive < zero || &authorization.min_net_receive > want_amount {
        return Err(SwapNetAuthorizationError::MinReceive);
    }
    if &authorization.max_fee + &authorization.min_net_receive > *want_amount {
        return Err(SwapNetAuthorizationError::SumExceedsWant);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwapFillAuthorizationError {
    Offer(SwapNetAuthorizationError),
    FillGive,
    FillWant,
    MaxFeeExceeded,
    MinReceiveNotMet,
}

impl SwapFillAuthorizationError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Offer(error) => error.code(),
            Self::FillGive => "SWAP_NET_AUTH_FILL_GIVE_INVALID",
            Self::FillWant => "SWAP_NET_AUTH_FILL_WANT_INVALID",
            Self::MaxFeeExceeded => "SWAP_NET_AUTH_MAX_FEE_EXCEEDED",
            Self::MinReceiveNotMet => "SWAP_NET_AUTH_MIN_RECEIVE_NOT_MET",
        }
    }
}

/// Authority consumed by one fill. Nonterminal fills consume it on the give
/// leg; a terminal fill (cancelRemainder) may instead consume the larger
/// capped want progress, because price improvement can satisfy the full
/// receive target while leaving give unspent.
fn fill_authorization(
    give_amount: &BigInt,
    want_amount: &BigInt,
    authorization: &SwapNetAuthorization,
    filled_give: &BigInt,
    filled_want: &BigInt,
    closes_remainder: bool,
) -> SwapNetAuthorization {
    let mut numerator = filled_give.clone();
    let mut denominator = give_amount.clone();
    if closes_remainder {
        let capped_want = if filled_want < want_amount {
            filled_want.clone()
        } else {
            want_amount.clone()
        };
        if &capped_want * &denominator > &numerator * want_amount {
            numerator = capped_want;
            denominator = want_amount.clone();
        }
    }
    SwapNetAuthorization {
        max_fee: (&authorization.max_fee * &numerator) / &denominator,
        min_net_receive: ceil_divide(&(&authorization.min_net_receive * &numerator), &denominator),
    }
}

/// The Hub's fee for one fill. It consumes the same signed progress as the
/// authorization, so rounding can never exceed the maker's fee budget.
/// Parity target: `deriveSwapFillPolicyFee`.
pub fn fill_policy_fee(
    give_amount: &BigInt,
    want_amount: &BigInt,
    filled_give: &BigInt,
    filled_want: &BigInt,
    bps: u16,
    closes_remainder: bool,
) -> BigInt {
    let max_fee = want_amount * bps / 10_000;
    let policy = SwapNetAuthorization {
        min_net_receive: want_amount - &max_fee,
        max_fee,
    };
    fill_authorization(
        give_amount,
        want_amount,
        &policy,
        filled_give,
        filled_want,
        closes_remainder,
    )
    .max_fee
}

/// Parity target: `assertSwapNetAuthorization`.
pub fn assert_fill_authorization(
    give_amount: &BigInt,
    want_amount: &BigInt,
    authorization: &SwapNetAuthorization,
    filled_give: &BigInt,
    filled_want: &BigInt,
    fee: &BigInt,
    closes_remainder: bool,
) -> Result<(), SwapFillAuthorizationError> {
    assert_offer_authorization(give_amount, want_amount, authorization)
        .map_err(SwapFillAuthorizationError::Offer)?;
    let zero = BigInt::from(0);
    if filled_give < &zero || filled_give > give_amount {
        return Err(SwapFillAuthorizationError::FillGive);
    }
    if filled_want < &zero
        || fee < &zero
        || fee > filled_want
        || (filled_want > &zero && fee >= filled_want)
    {
        return Err(SwapFillAuthorizationError::FillWant);
    }
    let allowed = fill_authorization(
        give_amount,
        want_amount,
        authorization,
        filled_give,
        filled_want,
        closes_remainder,
    );
    if fee > &allowed.max_fee {
        return Err(SwapFillAuthorizationError::MaxFeeExceeded);
    }
    if filled_want - fee < allowed.min_net_receive {
        return Err(SwapFillAuthorizationError::MinReceiveNotMet);
    }
    Ok(())
}

/// Authority for the resized offer: the original minus the pro-rata share of
/// the give leg that quantization removed.
pub fn requantize(
    give_amount: &BigInt,
    want_amount: &BigInt,
    authorization: &SwapNetAuthorization,
    next_give_amount: &BigInt,
    next_want_amount: &BigInt,
) -> Result<SwapNetAuthorization, SwapNetAuthorizationError> {
    assert_offer_authorization(give_amount, want_amount, authorization)?;
    let zero = BigInt::from(0);
    if next_give_amount <= &zero || next_give_amount > give_amount || next_want_amount <= &zero {
        return Err(SwapNetAuthorizationError::Remainder);
    }
    let removed_give = give_amount - next_give_amount;
    let removed = SwapNetAuthorization {
        max_fee: (&authorization.max_fee * &removed_give) / give_amount,
        min_net_receive: ceil_divide(
            &(&authorization.min_net_receive * &removed_give),
            give_amount,
        ),
    };
    let min_net_receive = &authorization.min_net_receive - removed.min_net_receive;
    let raw_max_fee = &authorization.max_fee - removed.max_fee;
    let max_allowed_fee = if next_want_amount > &min_net_receive {
        next_want_amount - &min_net_receive
    } else {
        BigInt::from(0)
    };
    let next = SwapNetAuthorization {
        max_fee: raw_max_fee.min(max_allowed_fee),
        min_net_receive,
    };
    assert_offer_authorization(next_give_amount, next_want_amount, &next)?;
    Ok(next)
}
