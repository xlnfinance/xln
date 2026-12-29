#![forbid(unsafe_code)]

//! Deterministic, path-copy Account execution.
//!
//! This is the canonical Account transition kernel used by resident Rust
//! authority and native replay. Production activation remains gate-controlled
//! until exact TS parity, checkpoint and crash-recovery evidence are green;
//! callers must not add a second transition implementation or a TS fallback.

// The module tree is a calque of `core/account` in TypeScript: same directory
// names, same file names, so the two implementations can be audited side by
// side. Anything without a TypeScript twin says so in its own header.
mod commitment;
mod consensus;
pub mod credit_policy;
pub mod cross_j_route;
mod crypto;
mod dispute;
mod error;
mod input;
mod j_claims;
pub mod lending;
mod state;
mod swap;
mod tx;

pub use commitment::CarriedSections;
pub use consensus::context::{AccountExecutionContext, SettlementExecutionContext};
pub use consensus::frame::hash::{
    AccountFrame, GENESIS_PREV_FRAME_HASH, MAX_POLICY_VERSION, canonical_tx_digest,
    canonical_tx_value, is_frame_hashable, parse_root_hex,
    unsupported_kind as unsupported_frame_tx_kind, wire_tx_value,
};
pub use consensus::incoming::apply::{
    AckOutcome, CommittedFrameEvidence, EndedOpening, HtlcEvidenceSecret,
    IncomingDeadlineViolation, IncomingFrameSecurityContext, IncomingOutcome, ReceiverClock,
    SignedIncomingFrame, apply_board_hanko_refresh, apply_incoming_ack, apply_incoming_ack_frame,
    apply_incoming_ack_frame_with_authority, apply_incoming_ack_with_authority,
    apply_incoming_frame, apply_incoming_frame_after_precheck, apply_incoming_frame_with_authority,
    apply_standalone_dispute, classify_incoming_frame_without_mutation, counterparty_refresh_epoch,
};
pub use consensus::incoming::deadline::ACCOUNT_NETWORK_ALLOWANCE_MS;
pub use consensus::incoming::refused_frame::has_signed_settlement;
pub use consensus::incoming::types::{
    AccountInputEnvelope, AccountInputEnvelopeRejection, AckFrameOutcome, AckFramePhase,
    BoardHankoRefreshInput, IncomingAck, IncomingFrame, SignedHead, StandaloneInputOutcome,
    validate_account_input_envelope,
};
pub use consensus::proposal::propose::{
    AccountProposalSelection, Disposition, DroppedTx, ProposalOutcome, ProposedFrame,
    propose_account_frame, propose_account_frame_with_selection,
};
pub use consensus::replica::{
    AccountAdmission, AccountConsensus, AccountDisputeFinality, AccountDisputeFinalityResult,
    AccountDisputeStartedFinality, AdmissionRejection, CommittedFrame, ConsensusSnapshot,
    CounterpartyDispute, DisputeDraft, OutboundAck, PendingFrame, PendingFrameSnapshot,
    RolledBackProposal,
};
pub use consensus::signing::{
    CertifiedBoardAuthority, SigningIdentity, verify_ack_hanko_with_authority,
    verify_dispute_hanko_with_authority, verify_frame_hanko_with_authority,
    verify_hanko_with_boards, verify_saved_hanko,
};
pub use crypto::{
    EcdsaRecoveryProfileSnapshot, address_of_private_key, derive_signer_address, derive_signer_key,
    ecdsa_recovery_profile_snapshot, normalize_recovery_byte, recover_signer_address, sign_digest,
};
pub use dispute::{
    DisputeAllowance, DisputeProof, DisputeProofBody, DisputeTransformerClause,
    build_dispute_proof, build_dispute_proof_body, dispute_proof_hash, proof_body_hash,
};
pub use input::mempool::{ACCOUNT_MEMPOOL_SIZE, MAX_HELD_TRUSTED_PAYMENTS};
pub use j_claims::{
    AccountSettledEvent, BoardActivatedEvent, CounterDisputeRegisteredEvent, DebtCreatedEvent,
    DebtEnforcedEvent, DebtForgivenEvent, DisputeFinalizationEvidence, DisputeFinalizedEvent,
    DisputeStartedEvent, EntityRegisteredEvent, EntityRegistryActionCancelledEvent,
    EntityRegistryActionExecutedEvent, ExternalAllowance, ExternalTokenBalance,
    ExternalWalletDeltaEvent, ExternalWalletSnapshotEvent, FoundationBootstrappedEvent,
    HankoBatchProcessedEvent, HashLadderRevealRegisteredEvent, JEventClaimTx, JEventMetadata,
    JurisdictionEvent, PendingJClaim, ProofAllowance, ProofBody, ProofTransformerClause,
    ReserveUpdatedEvent, SecretRevealedEvent, canonical_claim_tx,
    canonical_dispute_finalization_evidence_hash, canonical_dispute_finalization_evidence_key,
    canonical_event_key, canonical_event_value, canonical_events, canonical_events_hash,
    normalize_dispute_finalization_evidence,
};
pub use state::account_replica_shell::{AccountEnvelope, EnvelopeError};
pub use state::delta::{Delta, DeltaPerspective, TokenId};
pub use state::{RebalanceRefundState, RebalanceRequestFeeState};
pub use tx::apply::{AccountTransition, AccountVerdict, SequentialAccountEngine};
pub use xln_rscore_hanko::BoardDelays;
// The canonical value model is part of the engine's public boundary: the
// process layer decodes carried replica sections straight into it.
pub use error::{AccountRejection, StateError, TransitionError, ValidationRejection};
pub use state::identity::{
    AccountDomain, AccountIdentity, DepositoryAddress, EntityId, Side, WatchSeed,
};
pub use state::{
    AccountDisputeConfig, AccountReplica, AccountState, AccountStateSeed, LendingIntentKind,
};
pub use swap::{
    MAX_ACCOUNT_CROSS_J_SWAP_OFFERS, MAX_SWAP_OFFER_ID_BYTES, SwapMarketPolicy,
    SwapNetAuthorization, SwapOffer, SwapOfferSnapshot, SwapToken, assert_fill_authorization,
    canonical_pair_orientation, fill_policy_fee, is_canonical_offer_id,
};
pub use tx::apply_result::AccountOutput;
pub use tx::handlers::htlc::{
    HTLC_OPAQUE_CIPHERTEXT_VERSION, HtlcBoundaryError, HtlcDeliveryMode, HtlcHashlock, HtlcLock,
    HtlcLockTx, HtlcRejection, HtlcResolveOutcome, HtlcResolveTx, HtlcTiming, OpaqueHtlcCiphertext,
    encode_htlc_lock_value, htlc_lock_radix_key, htlc_lock_value_digest,
};
/// Verify the one canonical hash-ladder wire used by Account close and
/// cross-j registry forwarding. Entity must call this instead of growing a
/// second Keccak implementation at the parent layer.
pub fn verify_hash_ladder_binary(
    full_hash: &str,
    partial_root: &str,
    binary: &str,
) -> Result<u64, String> {
    tx::handlers::cross_j::verify_ladder(full_hash, partial_root, binary)
}
pub use tx::handlers::cross_j::{
    PullLockPreflight, cross_j_free_places, is_opening_late, live_source_order,
    pull_lock_preflight, validate_new_pull_slot,
};
/// The wire of an opening, as `verify_hash_ladder_binary` reads it.
pub fn encode_hash_ladder_binary(
    fill_ratio: u16,
    full_secret: &[u8; 32],
    reveals: &[[u8; 32]; 4],
) -> Vec<u8> {
    match fill_ratio {
        0 => Vec::new(),
        u16::MAX => full_secret.to_vec(),
        ratio => [&ratio.to_be_bytes()[..], &reveals.concat()].concat(),
    }
}
/// Ratio carried by a hash-ladder wire without re-hashing it (TS
/// `decodeHashLadderBinary`): the Account layer already verified the reveal.
pub fn decode_hash_ladder_ratio(binary: &str) -> Result<u64, String> {
    tx::handlers::cross_j::decode_ladder_ratio(binary)
}
pub use tx::handlers::rebalance::{BilateralRebalanceFeePolicy, RebalanceFeePolicySnapshot};
pub use tx::handlers::settlement::{
    PreparedDebtForgiveness, PreparedPostProof, PreparedSettlementDiff,
    PreparedSettlementExecution, SettlementExecutionError, SettlementHankoDraft,
    attach_settlement_hanko_witnesses, build_settlement_hanko_draft,
    can_auto_approve_settlement_ops, can_auto_approve_settlement_workspace,
    prepare_settlement_execution, settlement_is_unsigned, settlement_release_due,
    settlement_side_has_signed, settlement_workspace_body_hash, validate_settlement_ops,
    verify_settlement_workspace, verify_stored_settlement_workspace,
};
pub use tx::{ACCOUNT_TX_TYPES, AccountTx, DeliveryMode, LendingTermId, RebalanceRefundReason};
pub use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};
