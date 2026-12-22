//! Same-jurisdiction swap offers.

mod cancel;
pub(crate) mod market;
mod net_authorization;
mod offer;
mod quantization;
mod resolve;
mod transition;

pub(crate) use cancel::apply_cancel_request;
pub use market::{SwapMarketPolicy, SwapToken, canonical_pair_orientation};
pub use net_authorization::{SwapNetAuthorization, assert_fill_authorization, fill_policy_fee};
pub(crate) use offer::{
    MAX_ACCOUNT_CROSS_J_SWAP_OFFERS, MAX_ACCOUNT_SWAP_OFFERS, MAX_SWAP_OFFER_ID_BYTES,
};
pub use offer::{SwapOffer, SwapOfferSnapshot};
pub(crate) use resolve::{SwapResolveTx, apply_resolve};
pub(crate) use transition::{SwapOfferTx, apply_offer};
pub use transition::{cross_j_offer_has_place, cross_j_offer_terms_error};
