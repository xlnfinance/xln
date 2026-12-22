//! Native Runtime durability and recovery.

pub mod native;
pub(crate) mod outbox_index;

/// Current disposable-testnet database format, shared by HEAD and Entity manifests.
pub(crate) const STORAGE_SCHEMA_VERSION: u64 = 10;
