//! Native post-WAL Jurisdiction submission.
//!
//! The deterministic Runtime seals ordered J work in its ordinary outbox.
//! This module performs only external I/O after that frame is durable: exact
//! Batch ABI, Hanko verification, EIP-1559 signing and JSON-RPC publication.
//! A mined RPC receipt never mutates Runtime state; only receipt-trie-authenticated
//! watcher ingress may retire a sealed batch.

mod calldata;
#[path = "prepared/evm/evm_fee.rs"]
pub(crate) mod evm_fee;
#[path = "prepared/financial_replacement.rs"]
mod financial_replacement;
mod governance_lifecycle;
mod intent;
pub(crate) mod lifecycle;
#[path = "prepared/native_expiry.rs"]
mod native_expiry;
#[path = "prepared/native_replacement.rs"]
pub(crate) mod native_replacement;
#[path = "prepared/prepared_lifecycle.rs"]
mod prepared_lifecycle;
#[path = "prepared/prepared_wire.rs"]
pub(crate) mod prepared_wire;
pub(crate) mod provider_lifecycle;
pub(crate) mod reveal_carrier;
mod submission;
mod transaction;
mod tron;

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use prepared_lifecycle::tests::unsigned_prepared_attempt;

use thiserror::Error;

pub use calldata::{
    WatchtowerCounterDisputeCall, decode_process_batch_calldata,
    decode_watchtower_counter_dispute_calldata,
};
pub(crate) use evm_fee::approved_fee;
pub use evm_fee::{EvmFeeAuthorization, EvmFeeLimits};
pub(crate) use financial_replacement::decode_replacement;
pub use financial_replacement::{JPreparedReplacement, apply_j_prepared_replacement};
pub(crate) use governance_lifecycle::decode_governance_result;
pub use governance_lifecycle::{
    DurableGovernanceAttempt, GovernanceResultData, GovernanceResultOutcome,
    apply_governance_result, decode_pending_governance_attempts, encode_governance_result,
    prepare_governance_attempt, register_governance_attempt,
};
pub use intent::{
    JIntentError, JMaintenanceIntent, PreparedEntityJIntents, PreparedEntityRegistryActionIntent,
    prepare_certified_entity_j_intents,
};
pub use lifecycle::{
    DurableJSubmitAttempt, JAdapterFailure, JSubmitResultData, JSubmitResultOutcome,
    RetryJSubmitData, apply_j_submit_result, apply_j_submit_retry, build_j_submit_attempt_id,
    decode_pending_j_submit_attempts, encode_j_submit_result, encode_retry_j_submit,
};
pub use prepared_lifecycle::{
    JPreparedTransactionData, apply_j_prepared_transaction, encode_j_prepared_transaction,
    prune_completed_prepared_attempts,
};
pub(crate) use prepared_lifecycle::{decode_prepared, is_superseded_batch, superseded_batch_wires};
pub use provider_lifecycle::{
    DurableEntityRegistryActionAttempt, EntityRegistryActionResultData,
    EntityRegistryActionResultOutcome, RetryEntityRegistryActionData,
    apply_entity_registry_action_result, apply_entity_registry_action_retry,
    build_entity_registry_action_attempt_id, decode_pending_entity_registry_attempts,
    encode_entity_registry_action_result, encode_retry_entity_registry_action,
};
pub(crate) use submission::ControlBoardProposal;
pub use submission::{
    JSubmitConfig, JSubmitOutcome, JSubmitPreparation, JSubmitter, PayerNonce,
    ProcessedBatchEvidence,
};
pub use transaction::{Eip1559Transaction, SignedEip1559Transaction};
pub use xln_rscore_entity_kernel::j_batch::*;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DurableJAttempt {
    Batch(Box<DurableJSubmitAttempt>),
    EntityRegistry(DurableEntityRegistryActionAttempt),
    /// Exact TS maintenance lane: `mint` is a dev-chain administrative call,
    /// not a financial submit attempt and therefore has no retry FSM row.
    Governance(DurableGovernanceAttempt),
    Maintenance(JMaintenanceIntent),
    ScheduleRuntimeTx(crate::RuntimeTx),
}

impl From<DurableJSubmitAttempt> for DurableJAttempt {
    fn from(value: DurableJSubmitAttempt) -> Self {
        Self::Batch(Box::new(value))
    }
}

impl From<DurableEntityRegistryActionAttempt> for DurableJAttempt {
    fn from(value: DurableEntityRegistryActionAttempt) -> Self {
        Self::EntityRegistry(value)
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum JSubmitError {
    #[error(transparent)]
    Batch(#[from] xln_rscore_entity_kernel::JBatchError),
    #[error("RSCORE_J_HANKO:{0}")]
    Hanko(String),
    #[error("RSCORE_J_RPC:{0}")]
    Rpc(String),
    #[error("RSCORE_J_TRANSACTION:{0}")]
    Transaction(&'static str),
}

impl JSubmitError {
    /// A lost connection passes and a top-up cures missing gas: the signed step waits and is sent again.
    pub fn is_transient(&self) -> bool {
        matches!(self, Self::Rpc(_) | Self::Transaction("operator-unfunded"))
    }
}
