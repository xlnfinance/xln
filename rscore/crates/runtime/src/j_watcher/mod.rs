//! Authenticated finalized-J observation for the native Runtime.
//!
//! On EVM the selected RPC indexes discover event heights. At each hit the
//! watcher reconstructs the complete ordered receipt set and verifies the
//! EIP-2718 receipt trie root. Committed native TRON policy instead binds the
//! SolidityNode head and cross-checks complete receipts against `eth_getLogs`.
//! Both fence the observed blocks before and after the read, and only then turn
//! the full canonical contract-event catalog into typed Entity ingress. The
//! caller commits the returned cursor in the same Runtime WAL frame as the
//! generated ingress.

mod abi;
mod dispute_reference;
pub use dispute_reference::DisputeReferences;
mod http;
#[path = "read/log_pages.rs"]
mod log_pages;
mod observation;
mod receipt;
#[path = "read/token_registrations.rs"]
mod token_registrations;
mod token_registry;
pub(crate) mod tron;
mod types;
#[path = "read/wallet_snapshot.rs"]
mod wallet_snapshot;
mod watcher;
pub use wallet_snapshot::{WalletSnapshotError, read_wallet_snapshot};

pub(crate) use abi::{HASH_LADDER_REVEAL_REGISTERED_TOPIC, decode_static_words};
pub use http::HttpJsonRpc;
pub use observation::{
    FinalizedJHeader, ObserveJRange, decode_observe_j_range, encode_observe_j_range,
};
pub(crate) use receipt::safe_u64;
pub(crate) use token_registry::{read_erc20_token_registry, validate_live_catalogs};
pub use types::{
    FinalizedWatcherCursor, JWatcherConfig, JWatcherError, JWatcherPoll, JsonRpc,
    WatchedExternalWallet,
};
pub(crate) use types::{MAX_SAFE_INTEGER, RpcLog};
pub use watcher::poll_finalized_j_events;
pub(crate) use watcher::{
    capture_startup_target, poll_j_range, read_initial_watcher_anchor, reconcile_recovery_frontier,
    recover_dispute_references,
};
pub use xln_rscore_entity_kernel::{FinalizedJEventBatch, JClaimIngress, JReserveUpdate};

#[cfg(test)]
pub(crate) mod tests;
