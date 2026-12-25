//! Canonical path-keyed multi-Entity Runtime machine.
//!
//! The Runtime owns one resident Entity+Account stack. Ingress is queued in
//! deterministic FIFO order, one bounded prefix is applied, and the returned
//! replica is the only state that may be handed to durable storage. External
//! publication is deliberately outside this pure transition.

mod apply;
mod cross_j_sibling_views;
mod inbound_genesis;
mod mempool;
mod scheduled_input;
mod types;

#[cfg(test)]
pub(crate) mod tests;

#[cfg(test)]
pub(crate) use apply::{REFUSED_ATTEMPTS, input_merge::tests::signed_commands, live_slots};
pub use apply::{apply_runtime, apply_runtime_live};
pub(crate) use apply::{
    build_local_j_prefix_entity_input, build_pending_local_j_prefix_entity_input,
    inbound_command_error,
};
pub(crate) use cross_j_sibling_views::entities_with_account_work;
use cross_j_sibling_views::{AccountWorkView, has_account_work};
pub use cross_j_sibling_views::{
    CrossJOpeningRuntimeSlot, collect_cross_j_opening_room, collect_cross_j_opening_sibling_views,
};
pub use mempool::{SelectedRuntimeFrame, enqueue_runtime_input, select_runtime_frame};
#[cfg(test)]
pub(crate) use types::EntityPendingWork;
pub(crate) use types::materialization_due;
pub use types::{
    AccountCommitEvidence, AccountCommitSource, AppliedRuntimeFrame, AppliedRuntimeInput,
    FailedEntityProposal, RewindJHistory, RuntimeAdapterCommandMarker, RuntimeApplyPhaseProfile,
    RuntimeApplyResult, RuntimeEntityFrameContext, RuntimeEntityInput, RuntimeEntityKey,
    RuntimeEntityOutputs, RuntimeEntityReplica, RuntimeEntityState, RuntimeEntityWake,
    RuntimeFrameContext, RuntimeFrameTouches, RuntimeInput, RuntimeLimits, RuntimeLiveInput,
    RuntimeMachineError, RuntimeMempool, RuntimeOutputs, RuntimeReplica, RuntimeState,
    RuntimeTouchedAccount, RuntimeTx, RuntimeWake,
};
