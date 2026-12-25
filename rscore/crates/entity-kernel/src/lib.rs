#![forbid(unsafe_code)]

//! Pure Entity orchestration over already-committed Account transitions.
//!
//! This workspace module is selected only by the explicit Rust Entity stack.
//! Its TypeScript-generated fixtures keep the payment/same-j slice exact while
//! the production coordinator boundary is integrated.

#[path = "support/board_activation.rs"]
mod board_activation;
#[path = "support/certified_board.rs"]
mod certified_board;
mod command;
#[path = "support/commitment.rs"]
mod commitment;
mod consensus;
#[path = "account/credit_policy.rs"]
mod credit_policy;
#[path = "account/credit_request.rs"]
mod credit_request;
pub use credit_policy::CreditState;
mod cross_j;
#[path = "support/debt.rs"]
mod debt;
#[path = "support/entity_tx_schema.rs"]
mod entity_tx_schema;
mod error;
#[path = "support/external_wallet.rs"]
mod external_wallet;
mod hub_rebalance;
pub use hub_rebalance::hub_rebalance_waits_until;
pub mod j_batch;
mod j_events;
mod kernel;
mod lendbook;
mod local_control;
mod local_financial;
mod local_tx;
mod paybook;
mod swapbook;
pub use paybook::{
    DueSecret, due_secrets, locks_of_reveals, paybook_outbound_obligation, payment_timeout_held,
    waiting_secret_locks,
};
mod prepared_context;
#[path = "support/proposal.rs"]
mod proposal;
#[path = "support/provider_action.rs"]
mod provider_action;
mod resident;
mod scheduler;
mod scheduler_runtime;
#[path = "support/self_continuation.rs"]
mod self_continuation;
mod snapshot;
#[path = "storage/projection.rs"]
mod storage_projection;
mod types;
mod unsafe_account_frame;

/// How far a validator's clock may run ahead of another's. TS `TIMING.TIMESTAMP_DRIFT_MS`.
pub const TIMESTAMP_DRIFT_MS: u64 = 30_000;

pub use board_activation::{board_activation_height, resolve_activated_authority};
pub use certified_board::{
    CertifiedBoardRecord, CertifiedBoardSource, CertifiedBoardState, CertifiedBoardStorageNode,
    CertifiedBoardStoragePath, canonical_certified_board_record, canonical_certified_board_state,
    certified_board_stack_key, decode_canonical_certified_board_state,
    project_certified_board_storage_nodes,
};
pub use command::{
    EntityCommandBoard, EntityCommandDisposition, EntityCommandError, EntityCommandNonceRecord,
    EntityCommandNonceState, SignedEntityCommandV1, UNREGISTERED_ENTITY_COMMAND_STACK_KEY,
    advance_entity_command_nonce, assert_signed_entity_command,
    build_locally_authored_entity_command, canonical_entity_command_nonces,
    current_entity_command_board_hash, decode_signed_entity_command,
    get_entity_command_disposition, is_individual_entity_command_tx_kind,
    normalize_entity_command_nonce_board,
};
pub use commitment::{
    canonical_entity_kernel_output, canonical_swap_trading_pairs, collection_commitment,
    compute_entity_effects_parity_digest, compute_entity_owned_sections,
    decode_canonical_observers, decode_canonical_swap_trading_pairs,
};
pub use consensus::{
    CanonicalEntityTx, CertifiedEntityFrameLink, CertifiedEntityProposal,
    CertifiedEntityTransition, ConsensusMode, ENTITY_OWNED_CONSENSUS_FIELDS, ENTITY_TX_TYPES,
    EntityAuthorityError, EntityCertificationError, EntityConsensusConfig, EntityConsensusError,
    EntityConsensusSection, EntityConsensusState, EntityEncodingError, EntityFrame,
    EntityFrameAuthority, EntityFrameBody, EntityFrameDraft, EntityFrameError, EntityFrameEvent,
    EntityFrameLeader, EntityFrameWireMeasure, EntityFrameWireMeasureBody, EntityHankoWitness,
    EntityHankoWitnessMap, EntityLeaderState, EntityLineageError, EntityOutputError,
    EntitySingleSigner, EntityTokenUsdAnchors, EntityTransitionCertificationRequest,
    EntityTransitionError, EntityTxCatalogError, EntityTxKind, HashToSign, HashType,
    JPrefixRangeClaim, LocalEntityOutput, LocalEntityOutputTx, MAX_ENTITY_FRAME_BYTES,
    MAX_ENTITY_FRAME_TX_BYTES, MAX_ENTITY_FRAME_TXS, MAX_ENTITY_PROPOSAL_WIRE_BYTES,
    MAX_PROPOSE_ACCOUNTS_NOW_COUNTERPARTIES, PendingNonMutatingWake, PresignedManifest,
    PresignedManifestEntry, ProposeAccountsNow, ProposeAccountsNowError,
    ResidentEntityConsensusReplica, assert_propose_accounts_now_matches_state,
    build_certified_entity_frame_link, build_entity_hash_manifest,
    build_required_j_prefix_certificate, certify_entity_transition,
    certify_single_signer_entity_frame, compute_entity_consensus_root,
    compute_entity_events_parity_digest, compute_entity_frame_hash, compute_entity_section_digest,
    decode_propose_accounts_now, encode_entity_frame_context, entity_requires_j_prefix_certificate,
    is_entity_owned_consensus_field, measure_entity_frame_tx_bytes, measure_entity_frame_wire,
    project_entity_consensus_sections, sign_j_event_range, usd_token_anchors_from_jurisdiction,
};
pub use cross_j::{
    CrossJOpeningLeg, CrossJOpeningProposalSelection, CrossJOpeningRoom,
    CrossJOpeningSelectionError, CrossJOpeningSiblingEntityView,
    CrossJurisdictionAccountViewRequest, CrossJurisdictionApplyResult, ReceivedOpeningHalf,
    RevealCarry, apply_cross_jurisdiction_entity_txs, authorize_runtime_output,
    build_proposer_materializations, can_propose_beside_waiting_legs, cross_j_opening_account_ids,
    is_opening_permitted, open_target_swaps, proposer_clear_source_pulls,
    proposer_materialization_key, proposer_opening_legs, select_cross_j_opening_proposal,
    shares_opening_ladder, source_accounts_of_reveals,
};
pub use debt::{
    DebtDirection, DebtEntry, DebtEventType, DebtLedger, canonical_debt_entry,
    canonical_debt_ledger, decode_canonical_debt_entry, decode_canonical_debt_ledger,
};
pub use entity_tx_schema::require_entity_tx_schema;
pub use error::EntityKernelError;
pub use external_wallet::{
    ExternalWalletAllowanceRecord, ExternalWalletBalanceRecord, ExternalWalletState,
    canonical_external_wallet, decode_canonical_external_wallet,
};
pub use j_batch::{
    DraftBatchReserveIssue, DraftBatchReserveOpType, DraftBatchReserveSimulation, JBatch,
    JBatchError, JBatchState, JBatchStatus, LockedOwnControl, SealedJBatch, SentJBatch,
    canonical_j_batch, canonical_j_batch_state, decode_canonical_j_batch,
    decode_canonical_j_batch_state, decode_j_batch, decode_proof_body, encode_j_batch,
    encode_proof_body, proof_body_from_engine, proof_body_from_j_event, proof_body_hash,
    simulate_draft_batch_reserve_availability,
    simulate_draft_batch_reserve_availability_with_control,
};
pub use j_events::{
    CanonicalJEventBlock, EMPTY_J_HISTORY_ROOT, EntityJEventIngress, FinalizedJEventBatch,
    JClaimIngress, JEventClaimQueued, JHistoryStorageAnchor, JReserveUpdate,
    apply_finalized_j_event_batches, apply_j_history_anchor_with_account_conditions,
    canonical_j_event_blocks, canonical_j_event_range_hash, fold_j_history_root,
    j_event_range_digest, j_history_anchor_claim_digest, j_history_anchor_root,
    project_finalized_j_event_batch,
};
pub use kernel::apply_entity_kernel;
pub use lendbook::{
    LendingState, OverdueLendingLoan, canonical_lending_state, decode_canonical_lending_state,
    open_lending_requests, settle_overdue_lending_loans, summarize_lending_state,
};
pub use local_control::{
    EntityPropose, EntityVote, LocalEntityControlTx, ProfileUpdate, apply_local_entity_control_tx,
    decode_local_entity_control_tx,
};
pub use local_financial::{
    AccountEnvelopeMutation, DirectPaymentEntityTx, ExtendCreditEntityTx, HtlcPaymentEntityTx,
    LocalAccountFinancialView, LocalEntityFinancialTx, PlaceSwapOfferEntityTx,
    ProposeCancelSwapEntityTx, RequestCollateralEntityTx, RequestCreditEntityTx,
    decode_local_entity_financial_tx, htlc_payment_description_valid,
};
pub use local_tx::{
    AdmittedLocalEntityTx, CrossJurisdictionRuntimeOutput, LocalEntityTx, decode_local_entity_tx,
    is_cross_jurisdiction_entity_tx_kind,
};
pub use prepared_context::{
    DecodedOnionLayer, DecryptedHtlcLayer, DecryptedHtlcMaterializeInput,
    HtlcMaterializeEnvironment, HtlcMaterializeInput, PreparedAccountView, PreparedContextError,
    compute_htlc_envelope_context_hash, decode_onion_layer, decrypt_htlc_materialize_inputs,
    decrypt_opaque_htlc_layer, directional_fee_ppm, encode_onion_layer, encrypt_opaque_htlc_layer,
    materialize_decrypted_htlc_entries, materialize_htlc_prepared_entries,
    required_htlc_account_tokens, required_htlc_inbound, validate_htlc_materialize_input,
};
pub use proposal::{
    EntityProposal, EntityProposalVote, EntityProposals, EntityVoteChoice,
    canonical_entity_proposals, decode_canonical_entity_proposals, generate_entity_proposal_id,
    hash_entity_proposal_action,
};
pub use provider_action::{
    EntityRegistryActionIntent, EntityRegistryActionPayload, EntityRegistryActionState,
    canonical_entity_registry_action_intent, canonical_entity_registry_action_state,
    decode_canonical_entity_registry_action_intent, decode_canonical_entity_registry_action_state,
    hash_entity_registry_action,
};
pub use resident::{
    ResidentEntityCoreResult, ResidentEntityError, ResidentEntityOperation, ResidentEntityRequest,
    ResidentEntityResult, ResidentJEventProjection, apply_resident_entity_round,
    apply_resident_entity_round_core, collect_local_credit_policy_counterparties,
    counterparty_board_activations, local_tx_credit_policy_conflict,
};
pub use scheduler::{
    CrontabState, CrontabTaskMethod, CrontabTaskParam, CrontabTaskState, ScheduledHook,
    ScheduledHookKind, ScheduledHookMap, cancel_hook, schedule_hook,
};
pub use scheduler_runtime::{
    CrontabExecutionContext, HELD_JOB_SUFFIX, MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS, ScheduledWake,
    ScheduledWakeJob, ScheduledWakeJobKind, SchedulerCommand, SchedulerError, SchedulerExecution,
    collect_due_scheduled_wake_jobs, execute_crontab, hub_rebalance_tick, scheduled_wake_entity_tx,
};
pub use self_continuation::canonical_pending_self_continuations;
pub use snapshot::{
    EntityStateSnapshot, capture_entity_state, hydrate_cross_jurisdiction_offers,
    restore_entity_state,
};
pub use storage_projection::{
    EntityStorageProjection, EntityStorageProjectionError, project_entity_storage,
};
pub use swapbook::{
    BookOrder, BookPricePageEntrySnapshot, BookPricePageSnapshot, BookSideLevel, BookState,
    BookStateSnapshot, ORDERBOOK_PRICE_SCALE, OrderbookCapacity, OrderbookState,
    OrderbookStateSnapshot, PairDimensions, PairPolicy, SameJOffer, Side,
    canonical_pair_orientation, canonical_pair_policy, canonical_token_decimals,
    compute_book_commitment_hash, is_canonical_liquid_token,
};
#[cfg(feature = "bench")]
pub use swapbook::{OrderbookBenchmarkResult, run_orderbook_benchmark};
pub use types::{
    AccountProposalWork, BoardProposalAuthority, CommittedAccountTransition,
    ControlBoardSupporterVote, DeterministicContext, EntityCanonicalCollection, EntityJOutput,
    EntityKernelCommitments, EntityKernelOutput, EntityKernelResult, EntityProfile, EntityReferral,
    EntityRegistryGovernanceIntent, EntityStateSlice, EntitySwapPair, HtlcPreparedBinding,
    HtlcPreparedOutcome, HubProfile, KnownAccounts, OrderbookConsensusMetadata,
    OrderedAccountCommit, OriginatedHtlcDeliveryMode, PaybookEntry, PaybookState,
    PreparedHtlcEntry, PreparedOriginatedHtlcPayment, SpreadDistribution,
};

pub use prepared_context::PaymentTiming;

pub use lendbook::servicing::deadlines as lending_deadlines;

pub use lendbook::default_terms::build_default_bank_terms_txs;
