#[cfg(feature = "bench")]
mod benchmark;
mod book;
mod capacity;
pub use capacity::OrderbookCapacity;
pub(crate) use capacity::{OrderbookDebits, staged_token_debit};
mod commitment;
mod matcher;
mod math;
mod page;
mod policy;
mod resolve;
mod types;

#[cfg(feature = "bench")]
pub use benchmark::{OrderbookBenchmarkResult, run_orderbook_benchmark};
pub use commitment::compute_book_commitment_hash;
pub(crate) use matcher::{apply_cross_jurisdiction_fill_deltas, cross_executable_qty_lots};
pub use math::PRICE_SCALE as ORDERBOOK_PRICE_SCALE;
pub use page::{BookPricePageEntrySnapshot, BookPricePageSnapshot};
pub use policy::{
    canonical_pair_orientation, canonical_pair_policy, canonical_token_decimals,
    is_canonical_liquid_token,
};
pub use types::{
    BookOrder, BookSideLevel, BookState, BookStateSnapshot, OrderbookState, OrderbookStateSnapshot,
    PairDimensions, PairPolicy, SameJOffer, Side,
};

pub(crate) use matcher::{
    OrderbookPairJob, OrderbookPairResult, PreparedOrderbookStage, SameJOutputDelta,
    collect_orderbook_capacity_targets, install_orderbook_outputs, prepare_orderbook_outputs,
    validate_orderbook_outputs,
};
