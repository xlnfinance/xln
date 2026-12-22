//! Parity target: `core/account/tx/handlers/swap/resolve/types.ts`.

use num_bigint::BigInt;

use crate::Side;
use crate::swap::offer::SwapOffer;

/// One `swap_resolve` as the frame carries it.
pub(crate) struct SwapResolveTx<'a> {
    pub offer_id: &'a str,
    pub give_token_id: u32,
    pub want_token_id: u32,
    pub expected_resting_give_amount: &'a BigInt,
    pub give_amount: &'a BigInt,
    pub want_amount: &'a BigInt,
    pub fee_amount: &'a BigInt,
    pub cancel_remainder: bool,
}

pub(crate) struct ValidatedSwapResolve {
    pub offer: SwapOffer,
    pub cancel_remainder: bool,
    pub filled_give: BigInt,
    pub filled_want: BigInt,
    pub fee_amount: BigInt,
}

pub(crate) struct AppliedSwapResolve {
    pub resolve: ValidatedSwapResolve,
    pub maker_hold_side: Side,
}
