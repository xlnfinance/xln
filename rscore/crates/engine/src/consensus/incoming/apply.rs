//! Applying a counterparty's frame, and their ack of ours.
//!
//! Parity target: core/account/consensus/incoming/{preflight,collision,replay,
//! ack-commit,commit-root}.ts. Authentication comes first, then the structural
//! checks, then replay — and the frame commits only when our own replay
//! reproduces the exact account state root and frame hash the peer signed.

use crate::consensus::frame::hash::{AccountFrame, parse_root_hex};
use crate::consensus::proposal::propose::{DroppedTx, WindowExecution, execute_window};
use crate::consensus::rebalance::queue_post_commit_auto_rebalance;
use crate::consensus::replica::{AccountConsensus, DisputeDraft};
use crate::consensus::signing::{
    CertifiedBoardAuthority, SigningIdentity, verify_ack_hanko_with_authority,
    verify_frame_hanko_with_authority,
};
use crate::dispute::{
    counterparty_dispute_requirement_error, proof_body_hash, validate_counterparty_dispute_hash,
    validate_counterparty_dispute_shape, verify_counterparty_dispute_with_authority,
};
use crate::error::StateError;
use crate::input::mempool::ACCOUNT_MEMPOOL_SIZE;
use crate::tx::handlers::settlement::{is_refreshable_stale_hanko, signed_settlement_tokens};
use crate::{AccountExecutionContext, AccountOutput, AccountRejection, AccountTx, Side};

use super::types::{
    AccountInputEnvelope, AckFrameOutcome, AckFramePhase, BoardHankoRefreshInput, IncomingAck,
    IncomingFrame, StandaloneInputOutcome, validate_account_input_envelope,
};

use super::deadline::{
    ACCOUNT_NETWORK_ALLOWANCE_MS, incoming_deadline_violation, is_clock_refusable,
    is_incoming_credit_gated,
};
pub use super::deadline::{HtlcEvidenceSecret, IncomingDeadlineViolation};
use super::refused_frame::{
    committed_body, has_signed_settlement, is_below_refusal, is_pending_below_own_proof,
    refuse_stale_frame, withdraw_refused_frame,
};

/// `MAX_ACCOUNT_FRAME_TXS` (core/account/consensus/frame/hash.ts), which is
/// the mempool bound.
const MAX_ACCOUNT_FRAME_TXS: usize = ACCOUNT_MEMPOOL_SIZE;
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// The receiver's own clock, which is what decides whether a lock has expired.
///
/// Parity target: `securityContext.entityTimestamp` / `finalizedJHeight`
/// (core/account/consensus/index.ts). The frame's own clock stays the
/// committed clock — it is what the peer signed — but enforcement is judged
/// here, or the proposer would own our timeouts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReceiverClock {
    pub entity_timestamp: u64,
    pub finalized_j_height: u64,
}

/// Parent-owned verification context shared by both phases of `ack_frame`.
#[derive(Clone, Copy, Debug)]
pub struct IncomingFrameSecurityContext<'a> {
    pub clock: ReceiverClock,
    /// Transient parent Entity role. Hub replicas service requests; only user
    /// replicas may originate them automatically.
    pub owning_entity_is_hub: bool,
    pub peer_certified_board_authority: Option<&'a CertifiedBoardAuthority>,
    /// Parent-certified authority for the Account owner. Kept separate from
    /// the untrusted sender's record because duplicate ACKs authenticate our
    /// persisted historical Hanko, not the peer's proposal Hanko.
    pub local_certified_board_authority: Option<&'a CertifiedBoardAuthority>,
}

/// Authenticated frame evidence retained when the deadline policy requires a
/// dispute instead of accepting or rejecting the peer frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedIncomingFrame {
    pub frame: AccountFrame,
    pub state_hash: [u8; 32],
    pub frame_hanko: Vec<u8>,
}

/// The exact canonical frame whose bilateral commit an input completed.
///
/// Entity processing consumes the frame body, not only its hash: committed
/// transactions drive HTLC and swap follow-up work. The provenance bit keeps
/// the two commit paths distinct. A newly accepted peer frame is new work for
/// this replica, while an ACK only certifies the pending frame we already
/// proposed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommittedFrameEvidence {
    pub frame: AccountFrame,
    /// Canonical frame hash already authenticated (peer frame) or authored
    /// (our pending frame). Entity must bind to it, not hash the same body a
    /// second time after Account consensus has committed it.
    pub state_hash: [u8; 32],
    /// Domain of the resident Account that committed this frame. The frame
    /// body does not carry identity metadata, but Entity HTLC bindings require
    /// the exact domain and must not receive it as an unverified parent hint.
    pub domain: crate::AccountDomain,
    /// Exact outputs of each transaction in `frame.txs` order. Entity logic
    /// must not infer this association from output kind or cardinality.
    pub outputs_by_tx: Vec<Vec<AccountOutput>>,
    pub committed_via_new_frame: bool,
}

#[derive(Clone, Debug)]
pub enum IncomingOutcome {
    /// The frame is now the chain head; the ack is ours to send.
    Committed {
        height: u64,
        state_hash: [u8; 32],
        /// Raw signature created together with `ack_hanko`. The parent Entity
        /// commits it in the same manifest without repeating ECDSA signing.
        ack_signature: [u8; 65],
        ack_hanko: Vec<u8>,
        /// Worker-authored witness for the ACK dispute, when the draft still
        /// needs the parent Entity manifest to attach its Hanko.
        ack_dispute_signature: Option<Box<[u8; 65]>>,
        ack_dispute_hanko: Option<Vec<u8>>,
        /// What this frame's transactions said they did, in transaction order.
        /// The Entity frame commits them, so they travel with the verdict
        /// rather than being re-derived by whoever publishes it.
        events: Vec<String>,
        /// Set when our own same-height proposal lost the collision and its
        /// transactions went back to the queue.
        rolled_back: Option<crate::consensus::replica::RolledBackProposal>,
        committed_frame: Box<CommittedFrameEvidence>,
        /// The recovery proof our acknowledgement carries, when it carries
        /// one. It travels with the verdict because the acknowledgement is
        /// what the publisher sends, and it must not have to read the account
        /// back to learn what it just signed.
        ack_dispute: Option<Box<crate::consensus::replica::DisputeDraft>>,
    },
    /// We are LEFT and the peer raced us at the same height: our proposal
    /// stands and their frame is ignored until they ack it.
    CollisionIgnored {
        height: u64,
        /// Transactions still queued behind the proposal that won.
        queued: usize,
    },
    /// Already committed at this height with this hash: re-ack, do not replay.
    Duplicate {
        height: u64,
        state_hash: [u8; 32],
        ack_hanko: Vec<u8>,
        /// The same proof the original acknowledgement carried, replayed.
        ack_dispute: Option<Box<crate::consensus::replica::DisputeDraft>>,
    },
    /// Already behind our chain head: an at-least-once retransmission, which
    /// is applied as a no-op rather than treated as a fault.
    Stale {
        height: u64,
        current_height: u64,
    },
    /// The peer supplied a valid signed secret, but too little enforcement
    /// window remains to commit it off-chain safely. Runtime must open the
    /// canonical dispute with this exact evidence; treating it as an ordinary
    /// rejection can strand a valid preimage until expiry.
    DisputeRequired {
        reason: String,
        evidence_secrets: Vec<HtlcEvidenceSecret>,
        signed_frame: Box<SignedIncomingFrame>,
    },
    /// The frame came too late for its own terms. Our new proof of the committed
    /// state, one nonce above the frame, lets its proposer withdraw it.
    Refused {
        events: Vec<String>,
        proof: Box<crate::CounterpartyDispute>,
        signature: Box<[u8; 65]>,
    },
    Rejected {
        reason: String,
    },
}

#[derive(Clone, Debug)]
pub enum AckOutcome {
    /// The peer acknowledged our pending frame; it is committed on both sides,
    /// and only now may its effects leave the account.
    Committed {
        height: u64,
        state_hash: [u8; 32],
        /// Canonical acknowledgement event. Transaction handler events were
        /// speculative and are not replayed into the ACK's Entity frame.
        events: Vec<String>,
        /// Boxed: an ACK outcome is mostly the tiny accepted/rejected cases, and
        /// the committed frame is the only large thing in the enum.
        committed_frame: Box<CommittedFrameEvidence>,
    },
    /// Exact authenticated acknowledgement of the committed head. It is
    /// accepted as a no-op because the frame is already committed.
    Accepted {
        height: u64,
    },
    Rejected {
        reason: String,
    },
}

pub(super) fn rejected(reason: impl Into<String>) -> IncomingOutcome {
    IncomingOutcome::Rejected {
        reason: reason.into(),
    }
}

/// A signed peer frame we refuse is evidence for a dispute. Before H=1 there is
/// no signed state to dispute, so a stranger's bad first frame only evicts its
/// transaction; any other answer would let that stranger halt the Runtime.
///
/// Parity target: `disputeIncomingFrame` (core/account/consensus/result.ts).
/// The reason is hashed into the Account leaf, so its text is consensus data.
fn dispute_incoming_frame(
    current_height: u64,
    signed_frame: SignedIncomingFrame,
    reason: String,
    evidence_secrets: Vec<HtlcEvidenceSecret>,
) -> IncomingOutcome {
    if current_height == 0 {
        return rejected(format!("ACCOUNT_INPUT_FRAME_GENESIS_INVALID:{reason}"));
    }
    IncomingOutcome::DisputeRequired {
        reason,
        evidence_secrets,
        signed_frame: Box::new(signed_frame),
    }
}

/// Why our replay of a signed frame's transactions refuses the frame: `Err` is
/// the dispute reason, `Ok(Some(_))` a refusal that only evicts the input.
///
/// Parity target: `replayIncomingFrameOnClone` and
/// `classifyIncomingValidationFailure` (core/account/consensus/index.ts).
fn classify_replay(
    account: &AccountConsensus,
    frame: &AccountFrame,
    applied: &[AccountTx],
    dropped: Option<&DroppedTx>,
) -> Result<Option<IncomingOutcome>, String> {
    // Replay proves every claim against our own accumulators, so a transaction
    // that differs from the signed one carried another witness.
    let executed = applied.iter().chain(dropped.map(|row| &row.tx));
    if executed
        .zip(&frame.txs)
        .any(|(executed, signed)| executed != signed)
    {
        return Err(
            "Frame application failed: ACCOUNT_INPUT_FRAME_J_CLAIM_WITNESS_MISMATCH".into(),
        );
    }
    let Some(DroppedTx { rejection, .. }) = dropped else {
        return Ok(None);
    };
    let message = format!("Frame application failed: {}", rejection.message());
    let minimum_nonce = account.minimum_safe_settlement_nonce(account.replica().state().j_nonce());
    if is_refreshable_stale_hanko(account.replica(), minimum_nonce, &frame.txs, rejection) {
        return Ok(Some(rejected(format!(
            "ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO:{message}"
        ))));
    }
    // The settlement already moved the chain nonce, so a dispute with our stored
    // proof would revert the whole batch. Dropping the frame costs nothing: the
    // peer's next honest frame can still carry the claim.
    if matches!(rejection, AccountRejection::JClaimSkipsSettlement { .. }) {
        return Ok(Some(rejected(format!(
            "ACCOUNT_INPUT_FRAME_J_CLAIM_SKIPS_SETTLEMENT:{message}"
        ))));
    }
    Err(message)
}

fn ack_rejected(reason: impl Into<String>) -> AckOutcome {
    AckOutcome::Rejected {
        reason: reason.into(),
    }
}

fn reusable_duplicate_ack_hanko(
    local_hanko: Option<&[u8]>,
    account_owner: &[u8; 32],
    identity: &SigningIdentity,
    state_hash: &[u8; 32],
    height: u64,
    clock: ReceiverClock,
    local_authority: Option<&CertifiedBoardAuthority>,
) -> Result<Vec<u8>, StateError> {
    if identity.entity_id() != account_owner {
        return Err(StateError::Signing(format!(
            "DUPLICATE_ACK_LOCAL_IDENTITY_MISMATCH:height={height}"
        )));
    }
    let hanko = local_hanko.ok_or_else(|| {
        StateError::Signing(format!(
            "DUPLICATE_ACK_LOCAL_COMMITTED_FRAME_HANKO_MISSING:height={height}"
        ))
    })?;
    if let Some(authority) = local_authority {
        authority.assert_entity(account_owner)?;
    }
    verify_ack_hanko_with_authority(
        hanko,
        state_hash,
        account_owner,
        local_authority,
        clock.entity_timestamp,
    )
    .map_err(|error| {
        StateError::Signing(format!(
            "DUPLICATE_ACK_LOCAL_COMMITTED_FRAME_HANKO_INVALID:height={height}:{error}"
        ))
    })?;
    Ok(hanko.to_vec())
}

fn standalone_rejected(reason: impl Into<String>) -> StandaloneInputOutcome {
    StandaloneInputOutcome::Rejected {
        reason: reason.into(),
    }
}

/// Apply a heightless recovery witness. Its proof nonce sequences it; no fake
/// frame height is introduced solely to fit the frame/ACK reducer.
pub fn apply_standalone_dispute(
    account: &mut AccountConsensus,
    envelope: &AccountInputEnvelope,
    clock: ReceiverClock,
    dispute: crate::CounterpartyDispute,
    authority: Option<&CertifiedBoardAuthority>,
) -> Result<StandaloneInputOutcome, StateError> {
    if let Err(error) = validate_account_input_envelope(account, envelope) {
        return Ok(standalone_rejected(error.to_string()));
    }
    if let Some(authority) = authority {
        authority.assert_entity(&envelope.from_entity_id)?;
    }
    if let Err(error) = validate_counterparty_dispute_shape(&dispute) {
        return Ok(standalone_rejected(error.to_string()));
    }
    if let Err(error) = verify_counterparty_dispute_with_authority(
        account,
        &envelope.from_entity_id,
        &dispute,
        authority,
        clock.entity_timestamp,
        false,
    ) {
        return Ok(standalone_rejected(error.to_string()));
    }
    // The transport may repeat or reorder an honest refusal. A proof we hold, one
    // below it, or one not above our pending frame changes nothing and is no fault.
    let stored = account
        .counterparty_dispute()
        .map_or((0, false), crate::CounterpartyDispute::rank);
    if dispute.rank() <= stored
        || (account.pending().is_some()
            && dispute.nonce <= account.dispute().map_or(0, |own| own.nonce))
    {
        return Ok(StandaloneInputOutcome::Applied { events: Vec::new() });
    }
    if let Some(withdrawn) = withdraw_refused_frame(account, &dispute, clock)? {
        return Ok(withdrawn);
    }
    // Our pending frame and a signed settlement both hold nonces chosen above
    // the peer proof stored at that moment. A newer peer proof here would leave
    // that frame unable to replay and the settlement nonce behind the exit proof.
    if account.pending().is_some()
        || signed_settlement_tokens(account.replica())
            .map_err(StateError::TransitionFailed)?
            .is_some()
    {
        return Ok(standalone_rejected(
            "ACCOUNT_INPUT_DISPUTE_HANKO_INVALID:ACCOUNT_DISPUTE:DISPUTE_HANKO_WHILE_NONCE_RESERVED",
        ));
    }
    // The committed state, not our last proof: that one may belong to a frame the
    // peer refused, and its proof of a dropped state must not become our exit.
    if let Some(reason) = counterparty_dispute_requirement_error(
        committed_body(account)?.as_ref(),
        account.counterparty_dispute(),
        account.replica().state().j_nonce(),
        Some(&dispute),
        account.dispute(),
    ) {
        return Ok(standalone_rejected(reason));
    }
    account.store_counterparty_dispute(dispute);
    Ok(StandaloneInputOutcome::Applied { events: Vec::new() })
}

#[derive(Clone, Copy)]
struct StoredBoardHankoRefresh {
    board_epoch: u64,
    frame_height: u64,
    frame_hash: [u8; 32],
}

fn canonical_u64(
    fields: &[(String, xln_rscore_protocol::CanonicalValue)],
    name: &str,
) -> Result<u64, StateError> {
    let Some((_, xln_rscore_protocol::CanonicalValue::Number(value))) =
        fields.iter().find(|(field, _)| field == name)
    else {
        return Err(StateError::Envelope(format!(
            "COUNTERPARTY_BOARD_HANKO_REFRESH_FIELD:{name}"
        )));
    };
    value
        .as_str()
        .parse::<u64>()
        .map_err(|_| StateError::Envelope(format!("COUNTERPARTY_BOARD_HANKO_REFRESH_U64:{name}")))
}

fn hex_of(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut text, byte| {
        let _ = write!(text, "{byte:02x}");
        text
    })
}

fn stored_board_hanko_refresh(
    account: &AccountConsensus,
) -> Result<Option<StoredBoardHankoRefresh>, StateError> {
    let Some(value) = account
        .replica()
        .envelope()
        .field("counterpartyBoardHankoRefresh")
    else {
        return Ok(None);
    };
    let xln_rscore_protocol::CanonicalValue::Object(fields) = value else {
        return Err(StateError::Envelope(
            "COUNTERPARTY_BOARD_HANKO_REFRESH_OBJECT".to_string(),
        ));
    };
    let Some((_, xln_rscore_protocol::CanonicalValue::String(frame_hash))) =
        fields.iter().find(|(field, _)| field == "frameHash")
    else {
        return Err(StateError::Envelope(
            "COUNTERPARTY_BOARD_HANKO_REFRESH_FIELD:frameHash".to_string(),
        ));
    };
    Ok(Some(StoredBoardHankoRefresh {
        board_epoch: canonical_u64(fields, "boardEpoch")?,
        frame_height: canonical_u64(fields, "frameHeight")?,
        frame_hash: crate::parse_root_hex(frame_hash).ok_or_else(|| {
            StateError::Envelope("COUNTERPARTY_BOARD_HANKO_REFRESH_FRAME_HASH".to_string())
        })?,
    }))
}

/// The board epoch whose Hankos cover the committed frame; 0 when none does.
pub fn counterparty_refresh_epoch(account: &AccountConsensus) -> Result<u64, StateError> {
    Ok(stored_board_hanko_refresh(account)?
        .zip(account.current())
        .filter(|(refresh, head)| {
            (refresh.frame_height, refresh.frame_hash) == (head.frame.height, head.state_hash)
        })
        .map_or(0, |(refresh, _)| refresh.board_epoch))
}

fn refresh_metadata(
    board_epoch: u64,
    frame_height: u64,
    frame_hash: &[u8; 32],
) -> Result<xln_rscore_protocol::CanonicalValue, StateError> {
    let number = |value| {
        xln_rscore_protocol::CanonicalNumber::try_from_u64(value)
            .map(xln_rscore_protocol::CanonicalValue::Number)
            .map_err(|error| StateError::Envelope(error.to_string()))
    };
    Ok(xln_rscore_protocol::CanonicalValue::Object(vec![
        ("boardEpoch".to_string(), number(board_epoch)?),
        ("frameHeight".to_string(), number(frame_height)?),
        (
            "frameHash".to_string(),
            xln_rscore_protocol::CanonicalValue::String(format!("0x{}", hex_of(frame_hash))),
        ),
    ]))
}

/// A commit whose frame and proof the current board signed is itself a refresh.
/// `proof_by_previous` is `None` when the input carried no dispute proof.
///
/// Parity target: `advanceCounterpartyBoardHankoRefresh`
/// (core/account/consensus/dispute/hanko.ts).
fn advance_counterparty_board_refresh(
    account: &mut AccountConsensus,
    authority: Option<&CertifiedBoardAuthority>,
    height: u64,
    frame_hash: &[u8; 32],
    frame_by_previous: bool,
    proof_by_previous: Option<bool>,
) -> Result<(), StateError> {
    let Some(epoch) = authority
        .map(|authority| authority.board_epoch)
        .filter(|epoch| *epoch > 0 && !frame_by_previous)
    else {
        return Ok(());
    };
    let stored = stored_board_hanko_refresh(account)?.map(|refresh| refresh.board_epoch);
    let proof_is_current = match proof_by_previous {
        Some(by_previous) => !by_previous,
        None => account.counterparty_dispute().is_none() || stored.is_some_and(|it| it >= epoch),
    };
    if !proof_is_current || stored.is_some_and(|it| it > epoch) {
        return Ok(());
    }
    account.set_counterparty_board_refresh(refresh_metadata(epoch, height, frame_hash)?)
}

/// Replace historical witnesses under the current certified board without
/// manufacturing a new Account frame or changing bilateral money.
pub fn apply_board_hanko_refresh(
    account: &mut AccountConsensus,
    envelope: &AccountInputEnvelope,
    clock: ReceiverClock,
    input: BoardHankoRefreshInput,
    authority: Option<&CertifiedBoardAuthority>,
) -> Result<StandaloneInputOutcome, StateError> {
    if let Err(error) = validate_account_input_envelope(account, envelope) {
        return Ok(standalone_rejected(error.to_string()));
    }
    // Registration is epoch 0; only a BoardActivated board can need a refresh.
    if input.board_epoch == 0 || input.board_epoch > JS_MAX_SAFE_INTEGER {
        return Ok(standalone_rejected(format!(
            "ACCOUNT_BOARD_HANKO_REFRESH_BOARD_EPOCH_INVALID:{}",
            input.board_epoch
        )));
    }
    let Some(authority) = authority else {
        return Ok(standalone_rejected(
            "ACCOUNT_BOARD_HANKO_REFRESH_CERTIFIED_BOARD_MISSING",
        ));
    };
    authority.assert_entity(&envelope.from_entity_id)?;
    if input.board_epoch != authority.board_epoch {
        return Ok(standalone_rejected(format!(
            "ACCOUNT_BOARD_HANKO_REFRESH_BOARD_EPOCH_MISMATCH:{}:{}",
            input.board_epoch, authority.board_epoch
        )));
    }
    if let Some(previous) = stored_board_hanko_refresh(account)? {
        // A late previous-board ACK can commit h+1 after an honest refresh at
        // (N, h), so the peer must still be able to refresh (N, h+1).
        let not_newer =
            (input.board_epoch, input.height) <= (previous.board_epoch, previous.frame_height);
        let exact_retry = input.board_epoch == previous.board_epoch
            && input.height == previous.frame_height
            && input.frame_hash == previous.frame_hash;
        if not_newer && !exact_retry {
            return Ok(standalone_rejected(format!(
                "ACCOUNT_BOARD_HANKO_REFRESH_BOARD_EPOCH_ORDER_INVALID:{}:{}",
                input.board_epoch, previous.board_epoch
            )));
        }
    }
    let Some(current) = account.current() else {
        return Ok(standalone_rejected(format!(
            "ACCOUNT_BOARD_HANKO_REFRESH_HEIGHT_MISMATCH:{}:{}",
            input.height,
            account.current_height()
        )));
    };
    if input.height == 0
        || input.height > JS_MAX_SAFE_INTEGER
        || input.height != account.current_height()
        || input.height != current.frame.height
    {
        return Ok(standalone_rejected(format!(
            "ACCOUNT_BOARD_HANKO_REFRESH_HEIGHT_MISMATCH:{}:{}",
            input.height,
            account.current_height()
        )));
    }
    if input.frame_hash != current.state_hash {
        return Ok(standalone_rejected(format!(
            "ACCOUNT_BOARD_HANKO_REFRESH_FRAME_HASH_MISMATCH:0x{}:0x{}",
            hex_of(&input.frame_hash),
            hex_of(&current.state_hash)
        )));
    }
    let Some(frame_hanko) = input.frame_hanko.as_ref() else {
        return Ok(standalone_rejected(
            "ACCOUNT_BOARD_HANKO_REFRESH_FRAME_HANKO_MISSING",
        ));
    };
    if let Err(error) = verify_frame_hanko_with_authority(
        frame_hanko,
        &input.frame_hash,
        &envelope.from_entity_id,
        Some(authority),
    ) {
        return Ok(standalone_rejected(format!(
            "ACCOUNT_BOARD_HANKO_REFRESH_FRAME_HANKO_INVALID:{error}"
        )));
    }
    if let Some(dispute) = input.dispute.as_ref() {
        let matches_stored = account.counterparty_dispute().is_some_and(|stored| {
            dispute.hash == stored.hash
                && dispute.proof_body_hash == stored.proof_body_hash
                && dispute.nonce == stored.nonce
                && dispute.proposer_is_left == stored.proposer_is_left
        });
        if !matches_stored {
            return Ok(standalone_rejected(
                "ACCOUNT_BOARD_HANKO_REFRESH_DISPUTE_MISMATCH",
            ));
        }
        if let Err(error) = verify_counterparty_dispute_with_authority(
            account,
            &envelope.from_entity_id,
            dispute,
            Some(authority),
            clock.entity_timestamp,
            false,
        ) {
            return Ok(standalone_rejected(format!(
                "ACCOUNT_BOARD_HANKO_REFRESH_DISPUTE_INVALID:{error}"
            )));
        }
    } else if account.counterparty_dispute().is_some() {
        return Ok(standalone_rejected(
            "ACCOUNT_BOARD_HANKO_REFRESH_DISPUTE_HANKO_MISSING",
        ));
    }
    let metadata = refresh_metadata(input.board_epoch, input.height, &input.frame_hash)?;
    account.install_counterparty_board_hanko_refresh(
        frame_hanko.clone(),
        input.dispute,
        metadata,
    )?;
    Ok(StandaloneInputOutcome::Applied {
        events: vec![format!(
            "🔐 Refreshed Account frame {} Hankos under the current board",
            input.height
        )],
    })
}

/// Apply a peer's proposal.
pub fn apply_incoming_frame(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    envelope: &AccountInputEnvelope,
    clock: ReceiverClock,
    incoming: IncomingFrame,
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
    owning_entity_is_hub: bool,
) -> Result<IncomingOutcome, StateError> {
    apply_incoming_frame_with_authority(
        account,
        identity,
        envelope,
        incoming,
        swap_market,
        IncomingFrameSecurityContext {
            clock,
            owning_entity_is_hub,
            peer_certified_board_authority: None,
            local_certified_board_authority: None,
        },
    )
}

/// Apply a peer proposal against the exact current certified board supplied
/// by Entity consensus. This is the production registered-Entity entrypoint.
pub fn apply_incoming_frame_with_authority(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    envelope: &AccountInputEnvelope,
    incoming: IncomingFrame,
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
    security: IncomingFrameSecurityContext<'_>,
) -> Result<IncomingOutcome, StateError> {
    if let Some(outcome) =
        classify_incoming_frame_without_mutation(account, identity, envelope, &incoming, security)?
    {
        return Ok(outcome);
    }
    apply_incoming_frame_after_precheck(
        account,
        identity,
        envelope,
        incoming,
        swap_market,
        security,
    )
}

/// Execute incoming frame transition after the caller already confirmed
/// `classify_incoming_frame_without_mutation(...)` returned `Ok(None)`.
pub fn apply_incoming_frame_after_precheck(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    envelope: &AccountInputEnvelope,
    incoming: IncomingFrame,
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
    security: IncomingFrameSecurityContext<'_>,
) -> Result<IncomingOutcome, StateError> {
    let clock = security.clock;
    let peer_authority = security.peer_certified_board_authority;
    let IncomingFrame {
        frame,
        state_hash,
        frame_hanko,
        dispute,
    } = incoming;
    let current_height = account.current_height();

    let Some(frame_hanko) = frame_hanko else {
        return Ok(rejected("ACCOUNT_INPUT_FRAME_HANKO_MISSING"));
    };
    if let Some(dispute) = dispute.as_ref()
        && let Err(error) =
            validate_counterparty_dispute_hash(account, &envelope.from_entity_id, dispute)
    {
        return Ok(rejected(error.to_string()));
    }
    // At an equal nonce the role decides on chain. LEFT naming RIGHT would replace
    // its proof in our hands with a weaker one for the same state.
    let proposer = account.replica().owner_side().opposite();
    let proposer_is_left = proposer == Side::Left;
    if let Some(proof) = dispute.as_ref()
        && proof.proposer_is_left != proposer_is_left
    {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_PROPOSER_INVALID:DISPUTE_HANKO_PROPOSER_ROLE_MISMATCH: expected={proposer_is_left} received={}",
            proof.proposer_is_left
        )));
    }
    // SECURITY: authenticate before touching any state, exactly as preflight
    // does. An unsigned frame is not evidence of anything.
    if let Err(error) = verify_frame_hanko_with_authority(
        &frame_hanko,
        &state_hash,
        &envelope.from_entity_id,
        peer_authority,
    ) {
        return Ok(rejected(error.to_string()));
    }
    let received_hash = match frame.hash() {
        Ok(hash) => hash,
        Err(error) => return Ok(rejected(error.to_string())),
    };
    if received_hash != state_hash {
        return Ok(rejected("ACCOUNT_INPUT_FRAME_HASH_MISMATCH"));
    }
    if frame.txs.len() > MAX_ACCOUNT_FRAME_TXS {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID:txs:{}",
            frame.txs.len()
        )));
    }
    let refusable = frame.txs.iter().filter(|tx| is_clock_refusable(tx)).count();
    if refusable > 0 && refusable < frame.txs.len() {
        let kinds = frame.txs.iter().map(AccountTx::wire_name);
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID:CLOCK_REFUSABLE_TX_NOT_ISOLATED: {}",
            kinds.collect::<Vec<_>>().join(",")
        )));
    }
    if frame.timestamp
        > clock
            .entity_timestamp
            .saturating_add(ACCOUNT_NETWORK_ALLOWANCE_MS)
    {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID:skew:{}",
            frame.timestamp - clock.entity_timestamp
        )));
    }

    // Every input that can still move consensus authenticates the witness
    // here, before replay or collision handling mutates anything.
    if let Some(dispute) = dispute.as_ref()
        && let Err(error) = verify_counterparty_dispute_with_authority(
            account,
            &envelope.from_entity_id,
            dispute,
            peer_authority,
            clock.entity_timestamp,
            false,
        )
    {
        return Ok(rejected(error.to_string()));
    }

    if frame.height != current_height + 1 {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_HEIGHT_GAP:{}:{current_height}",
            frame.height
        )));
    }
    if frame.prev_frame_hash != account.prev_frame_hash() {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_PREV_MISMATCH:{}",
            frame.prev_frame_hash
        )));
    }
    let previous_timestamp = account.current().map(|current| current.frame.timestamp);
    let violation = if is_below_refusal(account, dispute.as_ref(), proposer) {
        Some(IncomingDeadlineViolation::Stale {
            reason: format!("ACCOUNT_FRAME_BELOW_REFUSAL: height={}", frame.height),
        })
    } else {
        incoming_deadline_violation(
            account.replica().state(),
            &frame,
            proposer,
            clock,
            previous_timestamp,
        )
    };
    let stale = match violation {
        None => None,
        Some(IncomingDeadlineViolation::Stale { reason }) => Some(reason),
        Some(IncomingDeadlineViolation::Reject { reason }) => return Ok(rejected(reason)),
        Some(IncomingDeadlineViolation::Dispute {
            reason,
            evidence_secrets,
        }) => {
            return Ok(dispute_incoming_frame(
                current_height,
                SignedIncomingFrame {
                    frame,
                    state_hash,
                    frame_hanko,
                },
                reason,
                evidence_secrets,
            ));
        }
    };

    // Each side may propose once at a height. If both race, the LEFT entity's
    // frame wins: the loser's proposal never acquired the counterparty Hanko
    // it would need to be enforceable. The full chain, certificate and
    // deadline preflight above runs first, matching TypeScript: malformed
    // same-height traffic is a rejection, not a collision decision.
    let collides = account
        .pending()
        .is_some_and(|pending| pending.frame.height == frame.height);
    if collides {
        if account.replica().owner_side() == Side::Left
            && (stale.is_some()
                || !super::refused_frame::can_replay_repayment(account, &frame, dispute.as_ref())?)
        {
            return Ok(IncomingOutcome::CollisionIgnored {
                height: frame.height,
                queued: account.mempool().len(),
            });
        }
        if account.last_rollback_frame_hash() == Some(&state_hash) {
            return Ok(rejected(format!(
                "ACCOUNT_INPUT_FRAME_ROLLBACK_DUPLICATE:{}",
                frame.height
            )));
        }
    }
    if let Some(reason) = stale {
        return refuse_stale_frame(account, identity, proposer, dispute.as_ref(), reason);
    }

    // The committed clock is the peer's — it is what they signed — but
    // enforcement is judged on our own clock, so a backdated frame cannot
    // decide our timeouts for us.
    let settlement =
        account.settlement_execution_context(security.peer_certified_board_authority.copied());
    let context = AccountExecutionContext::with_market(
        frame.timestamp,
        clock.entity_timestamp,
        clock.finalized_j_height,
        current_height,
        frame.j_height,
        std::sync::Arc::clone(swap_market),
    )
    .with_settlement(settlement);
    let execution = execute_window(
        account.replica(),
        proposer,
        frame.txs.clone(),
        &[],
        &context,
        true,
        None,
    )?;
    let WindowExecution {
        mut candidate,
        applied,
        outputs_by_tx,
        mut events,
        consensus_effects,
        dropped,
        unreached: _,
    } = execution;
    // The peer signed these transactions into the frame, so a rejection is a
    // disagreement about the whole frame, never one dropped transaction.
    let disputed = |frame, frame_hanko, reason| {
        let signed_frame = SignedIncomingFrame {
            frame,
            state_hash,
            frame_hanko,
        };
        Ok(dispute_incoming_frame(
            current_height,
            signed_frame,
            reason,
            Vec::new(),
        ))
    };
    match classify_replay(account, &frame, &applied, dropped.first()) {
        Ok(None) => {}
        Ok(Some(refused)) => return Ok(refused),
        Err(reason) => return disputed(frame, frame_hanko, reason),
    }
    if candidate.refresh_account_state_root()? != frame.account_state_root {
        let reason = "Bilateral account state root mismatch".into();
        return disputed(frame, frame_hanko, reason);
    }
    let mut first_step_error = None;
    if let Some(policy) = &account.creditor
        && frame.txs.len() > 1
        && frame.txs.iter().any(is_incoming_credit_gated)
    {
        let mut prev = account.replica().clone();
        for tx in &applied {
            let mut next = prev.clone();
            match crate::tx::apply::apply_to_candidate(&mut next, proposer, tx, Some(&context)) {
                Ok(crate::tx::apply_types::MutationDecision::Applied { .. }) => {
                    if is_incoming_credit_gated(tx)
                        && let Some(msg) = policy.transition_error(&prev, &next)?
                    {
                        first_step_error = Some(msg);
                        break;
                    }
                    prev = next;
                }
                Ok(crate::tx::apply_types::MutationDecision::Rejected { rejection, .. }) => {
                    return Err(StateError::TransitionFailed(format!(
                        "INCOMING_CREDIT_STEP_REPLAY_REJECTED:{rejection:?}"
                    )));
                }
                Err(error) => {
                    return Err(StateError::TransitionFailed(error.to_string()));
                }
            }
        }
    }
    let expected_proof_body_hash = candidate
        .clause_evaluator()
        .map(|transformer| proof_body_hash(&candidate, transformer))
        .transpose()?;
    let effect_preview = account.preview_consensus_effects(&consensus_effects)?;
    // The peer holds our Hanko on the pending frame that this one replaces, and
    // on every older state. Equal proof bodies are no excuse: LEFT could copy our
    // reveal with a proof no higher than the old state, then dispute with it.
    let own_rank = effect_preview.local.map_or((0, false), DisputeDraft::rank);
    let unproven = collides
        && dispute
            .as_ref()
            .is_none_or(|proof| proof.rank() <= own_rank);
    // Refuse a local credit breach with a signed proof on the unchanged state
    // so the sender can withdraw its pending frame without starting a dispute.
    // Only unsolicited credit-gated proposals trigger local creditor checks, and
    // colliding lower-or-equal-rank proposals must never elicit a refusal proof.
    if frame.txs.iter().any(is_incoming_credit_gated)
        && let Some(policy) = &account.creditor
        && let Some(message) = match first_step_error {
            Some(msg) => Some(msg),
            None => policy.transition_error(account.replica(), &candidate)?,
        }
    {
        // RIGHT may have sent a refusal at n+1 while keeping its pending
        // frame. Repeat that answer only if LEFT still outranks that frame.
        let repeats_refusal = unproven
            && dispute.as_ref().is_some_and(|proof| {
                proof.nonce.checked_add(1) == Some(own_rank.0)
                    && own_rank.1 == proof.proposer_is_left
                    && account
                        .pending()
                        .and_then(|pending| pending.proposal_dispute())
                        .is_some_and(|pending| proof.rank() > pending.rank())
            });
        // Runtime releases this reply only for a validated pair. Neither
        // opening is committed. The proof covers the unchanged target.
        let target_refusal = proposer == Side::Left
            && account.pending().is_none()
            && frame.isolated_target_token().is_some()
            && dispute.as_ref().is_some_and(|proof| proof.proposer_is_left);
        let can_refuse = (!unproven || repeats_refusal)
            && account.current_height() > 0
            && !has_signed_settlement(account)?
            && expected_proof_body_hash.is_some()
            && dispute.is_some()
            && !frame
                .txs
                .iter()
                .any(crate::tx::handlers::settlement::is_settlement_hanko)
            && (target_refusal
                || !frame
                    .txs
                    .iter()
                    .any(super::deadline::is_non_evictable_cross_j_credit_tx));
        if can_refuse {
            if let Some(reason) = counterparty_dispute_requirement_error(
                expected_proof_body_hash.as_ref(),
                effect_preview.counterparty,
                candidate.state().j_nonce(),
                dispute.as_ref(),
                None,
            ) {
                return disputed(frame, frame_hanko, reason);
            }
            return refuse_stale_frame(account, identity, proposer, dispute.as_ref(), message);
        }
        let requirement = if unproven {
            let nonce = effect_preview.local.map(|own| own.nonce.to_string());
            Some(format!(
                "DISPUTE_HANKO_REQUIRED_TO_REPLACE_PENDING_FRAME: localNonce={}",
                nonce.as_deref().unwrap_or("undefined")
            ))
        } else {
            counterparty_dispute_requirement_error(
                expected_proof_body_hash.as_ref(),
                effect_preview.counterparty,
                candidate.state().j_nonce(),
                dispute.as_ref(),
                effect_preview.local,
            )
        };
        if let Some(reason) = requirement {
            return disputed(frame, frame_hanko, reason);
        }
        return Ok(rejected(message));
    }
    let requirement = if unproven {
        let nonce = effect_preview.local.map(|own| own.nonce.to_string());
        Some(format!(
            "DISPUTE_HANKO_REQUIRED_TO_REPLACE_PENDING_FRAME: localNonce={}",
            nonce.as_deref().unwrap_or("undefined")
        ))
    } else {
        counterparty_dispute_requirement_error(
            expected_proof_body_hash.as_ref(),
            effect_preview.counterparty,
            candidate.state().j_nonce(),
            dispute.as_ref(),
            effect_preview.local,
        )
    };
    if let Some(reason) = requirement {
        return disputed(frame, frame_hanko, reason);
    }
    account.apply_consensus_effects(&consensus_effects)?;

    // Only now, with the frame proven to be one we can commit, does our own
    // proposal give way to it.
    //
    // Parity target: `applySameHeightIncomingFrameRollback`
    // (core/account/consensus/index.ts), which runs after the replay.
    let rolled_back = if collides {
        account.note_rollback_winner(state_hash);
        account.rollback_pending()?
    } else {
        None
    };

    let (ack_signature, ack_hanko) = identity.sign_frame_with_raw(&state_hash)?;
    // Their proof of the state they just proposed was authenticated against
    // the reconstructed Solidity digest before replay, then checked against
    // this exact candidate proof body above. Only now may it be retained.
    let has_dispute = dispute.is_some();
    if let Some(dispute) = dispute {
        account.store_counterparty_dispute(dispute);
    }
    // Our own proof of the same state, which the acknowledgement carries. It
    // is built for the side that proposed the frame, because that is the side
    // the jurisdiction checks it against.
    let ack_dispute = match candidate.clause_evaluator().copied() {
        None => None,
        Some(transformer) => {
            account.refresh_ack_dispute_draft(&candidate, &transformer, proposer == Side::Left)?
        }
    };
    let (ack_dispute_signature, ack_dispute_hanko) = match ack_dispute.as_ref() {
        Some(dispute) if dispute.hanko.is_none() => {
            let (signature, hanko) = identity.sign_frame_with_raw(&dispute.hash)?;
            (Some(signature), Some(hanko))
        }
        Some(_) | None => (None, None),
    };
    let domain = candidate.state().identity().domain().clone();
    account.commit_from_peer(
        candidate,
        &frame,
        state_hash,
        frame_hanko,
        ack_hanko.clone(),
    );
    // Both witnesses passed the current-board-only checks above.
    advance_counterparty_board_refresh(
        account,
        peer_authority,
        frame.height,
        &state_hash,
        false,
        has_dispute.then_some(false),
    )?;
    // The ack this outcome carries is one the Entity commits in the account
    // leaf until a later proposal carries it, so the account remembers sending
    // it rather than the wire remembering for it.
    account.note_outbound_ack(
        frame.height,
        state_hash,
        ack_hanko.clone(),
        ack_dispute.clone(),
    );
    // Keep the freshly authored local proof during this existing worker visit.
    // The returned draft stays witness-free so Entity certification preserves
    // the same secondary manifest entry and signed bytes.
    if let (Some(dispute), Some(hanko)) = (&ack_dispute, &ack_dispute_hanko) {
        account.attach_locally_signed_dispute_hanko(dispute.hash, hanko.clone())?;
    }
    let queued = queue_post_commit_auto_rebalance(
        account,
        security.owning_entity_is_hub,
        clock.entity_timestamp,
        "accountConsensus:postCommitAutoRebalance",
    )?;
    if queued > 0 {
        events.push(format!(
            "🔄 Auto-rebalance queued {queued} tx(s) after frame commit"
        ));
    }
    Ok(IncomingOutcome::Committed {
        height: frame.height,
        state_hash,
        ack_signature,
        ack_hanko,
        ack_dispute_signature: ack_dispute_signature.map(Box::new),
        ack_dispute_hanko,
        events,
        rolled_back,
        ack_dispute: ack_dispute.map(Box::new),
        committed_frame: Box::new(CommittedFrameEvidence {
            frame,
            state_hash,
            domain,
            outputs_by_tx,
            committed_via_new_frame: true,
        }),
    })
}

/// Classify proposal outcomes which provably cannot mutate Account state.
///
/// The resident forest calls this before creating a copy-on-write candidate,
/// and the canonical apply entrypoint calls the same function before its
/// mutating path. Keeping one classifier prevents the optimization from
/// becoming a second Account formula.
pub fn classify_incoming_frame_without_mutation(
    account: &AccountConsensus,
    identity: &SigningIdentity,
    envelope: &AccountInputEnvelope,
    incoming: &IncomingFrame,
    security: IncomingFrameSecurityContext<'_>,
) -> Result<Option<IncomingOutcome>, StateError> {
    if let Err(error) = validate_account_input_envelope(account, envelope) {
        return Ok(Some(rejected(error.to_string())));
    }
    if let Some(authority) = security.peer_certified_board_authority {
        authority.assert_entity(&envelope.from_entity_id)?;
    }
    if let Some(dispute) = incoming.dispute.as_ref()
        && let Err(error) = validate_counterparty_dispute_shape(dispute)
    {
        return Ok(Some(rejected(error.to_string())));
    }

    // At-least-once replay may re-ACK only the exact proposal certificate that
    // originally committed this head. The stored bytes were authenticated at
    // commit time, so byte equality is sufficient and remains valid across a
    // later board rotation; accepting a missing or freshly signed substitute
    // would turn equal (height, hash) into a second source of authority.
    // Equal-height hash conflicts deliberately fall through to active
    // validation: they are not stale traffic.
    let current_height = account.current_height();
    if incoming.frame.height == current_height
        && account
            .current()
            .is_some_and(|committed| committed.state_hash == incoming.state_hash)
    {
        // The supplied state_hash field is not self-authenticating. Bind it
        // back to the exact frame body before the duplicate fast path, or an
        // altered body carrying a copied hash would bypass normal validation.
        let received_hash = match incoming.frame.hash() {
            Ok(hash) => hash,
            Err(error) => return Ok(Some(rejected(error.to_string()))),
        };
        if received_hash != incoming.state_hash {
            return Ok(Some(rejected(format!(
                "DUPLICATE_FRAME_BYTES_CONFLICT:height={current_height}"
            ))));
        }
        let Some(frame_hanko) = incoming
            .frame_hanko
            .as_deref()
            .filter(|hanko| !hanko.is_empty())
        else {
            return Ok(Some(rejected("ACCOUNT_INPUT_FRAME_HANKO_MISSING")));
        };
        if account.counterparty_committed_frame_hanko() != Some(frame_hanko) {
            return Ok(Some(rejected("ACCOUNT_INPUT_FRAME_HANKO_CONFLICT")));
        }
        let ack_hanko = reusable_duplicate_ack_hanko(
            account.local_committed_frame_hanko(),
            account.replica().owner().as_bytes(),
            identity,
            &incoming.state_hash,
            incoming.frame.height,
            security.clock,
            security.local_certified_board_authority,
        )?;
        return Ok(Some(IncomingOutcome::Duplicate {
            height: incoming.frame.height,
            state_hash: incoming.state_hash,
            ack_hanko,
            // A re-sent acknowledgement carries the proof the original one
            // did, which the account still holds.
            ack_dispute: account
                .outbound_ack()
                .filter(|ack| ack.height == incoming.frame.height)
                .and_then(|ack| ack.dispute.clone())
                .map(Box::new),
        }));
    }
    if incoming.frame.height < current_height {
        return Ok(Some(IncomingOutcome::Stale {
            height: incoming.frame.height,
            current_height,
        }));
    }
    Ok(None)
}

/// Apply the peer's ack of our pending frame.
pub fn apply_incoming_ack(
    account: &mut AccountConsensus,
    envelope: &AccountInputEnvelope,
    incoming: IncomingAck,
    owning_entity_is_hub: bool,
) -> Result<AckOutcome, StateError> {
    apply_incoming_ack_with_authority(
        account,
        envelope,
        ReceiverClock {
            entity_timestamp: 0,
            finalized_j_height: 0,
        },
        incoming,
        None,
        owning_entity_is_hub,
    )
}

/// Apply an ACK as historical evidence for an already-authored pending frame.
/// The current board always verifies; the exact previous board verifies only
/// inside its certified grace window. Fresh incoming frames use the separate
/// current-board-only verifier above.
pub fn apply_incoming_ack_with_authority(
    account: &mut AccountConsensus,
    envelope: &AccountInputEnvelope,
    clock: ReceiverClock,
    incoming: IncomingAck,
    authority: Option<&CertifiedBoardAuthority>,
    owning_entity_is_hub: bool,
) -> Result<AckOutcome, StateError> {
    apply_incoming_ack_with_authority_mode(
        account,
        envelope,
        clock,
        incoming,
        authority,
        owning_entity_is_hub,
        true,
    )
}

fn apply_incoming_ack_with_authority_mode(
    account: &mut AccountConsensus,
    envelope: &AccountInputEnvelope,
    clock: ReceiverClock,
    incoming: IncomingAck,
    authority: Option<&CertifiedBoardAuthority>,
    owning_entity_is_hub: bool,
    allow_predecessor_noop: bool,
) -> Result<AckOutcome, StateError> {
    if let Err(error) = validate_account_input_envelope(account, envelope) {
        return Ok(AckOutcome::Rejected {
            reason: error.to_string(),
        });
    }
    if let Some(authority) = authority {
        authority.assert_entity(&envelope.from_entity_id)?;
    }
    let IncomingAck {
        height,
        frame_hash,
        frame_hanko,
        dispute,
    } = incoming;
    if let Some(dispute) = dispute.as_ref()
        && let Err(error) = validate_counterparty_dispute_shape(dispute)
    {
        return Ok(ack_rejected(error.to_string()));
    }

    let mut proof_by_previous = None;
    if let Some(dispute) = dispute.as_ref() {
        match verify_counterparty_dispute_with_authority(
            account,
            &envelope.from_entity_id,
            dispute,
            authority,
            clock.entity_timestamp,
            true,
        ) {
            Ok(by_previous) => proof_by_previous = Some(by_previous),
            Err(error) => return Ok(ack_rejected(error.to_string())),
        }
    }

    let current_height = account.current_height();
    if allow_predecessor_noop && current_height.checked_sub(1) == Some(height) && height > 0 {
        let Some(expected_hash) = account
            .current()
            .and_then(|current| parse_root_hex(&current.frame.prev_frame_hash))
        else {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_PREDECESSOR_HASH_MISSING"));
        };
        if frame_hash != expected_hash {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_HASH_MISMATCH"));
        }
        let Some(frame_hanko) = frame_hanko.filter(|hanko| !hanko.is_empty()) else {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_HANKO_MISSING"));
        };
        if let Err(error) = verify_ack_hanko_with_authority(
            &frame_hanko,
            &frame_hash,
            &envelope.from_entity_id,
            authority,
            clock.entity_timestamp,
        ) {
            return Ok(ack_rejected(error.to_string()));
        }
        // The optional predecessor dispute witness was authenticated above,
        // but cannot replace current Account dispute evidence.
        return Ok(AckOutcome::Accepted { height });
    }

    let pending_height = account.pending().map(|pending| pending.frame.height);
    if height == current_height && height > 0 {
        let Some(current) = account.current() else {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_CURRENT_FRAME_MISSING"));
        };
        if frame_hash != current.state_hash {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_HASH_MISMATCH"));
        }
        let Some(frame_hanko) = frame_hanko.filter(|hanko| !hanko.is_empty()) else {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_HANKO_MISSING"));
        };
        if account.counterparty_committed_frame_hanko() != Some(frame_hanko.as_slice()) {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_HANKO_CONFLICT"));
        }
        // After a refusal we hold a newer proof of this same state. The peer's
        // next frame still carries its older ACK proof: it adds nothing and is
        // no conflict.
        if dispute.as_ref().is_some_and(|incoming| {
            account.counterparty_dispute().is_none_or(|stored| {
                let superseded = incoming.nonce < stored.nonce
                    && incoming.proof_body_hash == stored.proof_body_hash;
                stored != incoming && !superseded
            })
        }) {
            return Ok(ack_rejected("ACCOUNT_INPUT_ACK_DISPUTE_HANKO_CONFLICT"));
        }
        if let Err(error) = verify_ack_hanko_with_authority(
            &frame_hanko,
            &frame_hash,
            &envelope.from_entity_id,
            authority,
            clock.entity_timestamp,
        ) {
            return Ok(ack_rejected(error.to_string()));
        }
        return Ok(AckOutcome::Accepted { height });
    }

    let Some(pending_height) = pending_height else {
        return Ok(AckOutcome::Rejected {
            reason: format!("ACCOUNT_INPUT_ACK_UNMATCHED:{height}:none"),
        });
    };
    if height != pending_height {
        return Ok(AckOutcome::Rejected {
            reason: format!("ACCOUNT_INPUT_ACK_UNMATCHED:{height}:{pending_height}"),
        });
    }

    if is_pending_below_own_proof(account) {
        return Ok(ack_rejected("ACK_FOR_FRAME_BELOW_OWN_REFUSAL"));
    }
    let Some(frame_hanko) = frame_hanko.filter(|hanko| !hanko.is_empty()) else {
        return Ok(AckOutcome::Rejected {
            reason: "ACCOUNT_INPUT_ACK_HANKO_MISSING".to_string(),
        });
    };
    let pending = account.pending().ok_or_else(|| {
        StateError::TransitionFailed("ACCOUNT_PENDING_DISAPPEARED_DURING_ACK".to_string())
    })?;
    // Pending ACKs must certify the local proposal and strictly advance
    // its live nonce, even if its body is unchanged (verifyPendingAckCertificate).
    let j_nonce = account.replica().state().j_nonce();
    if let Some(proof) = dispute.as_ref() {
        let expected = account.replica().owner_side() == Side::Left;
        if proof.proposer_is_left != expected {
            return Ok(ack_rejected(format!(
                "DISPUTE_HANKO_PROPOSER_ROLE_MISMATCH: expected={expected} received={}",
                proof.proposer_is_left
            )));
        }
        if let Some(local) = account.dispute()
            && local.nonce > j_nonce
            && proof.nonce <= local.nonce
        {
            return Ok(ack_rejected(format!(
                "DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF: received={} local={}",
                proof.nonce, local.nonce
            )));
        }
    }
    if let Some(reason) = counterparty_dispute_requirement_error(
        account.dispute().map(|draft| &draft.proof_body_hash),
        account.counterparty_dispute(),
        j_nonce,
        dispute.as_ref(),
        account.dispute(),
    ) {
        return Ok(ack_rejected(reason));
    }
    if pending.state_hash != frame_hash {
        return Ok(AckOutcome::Rejected {
            reason: "ACCOUNT_INPUT_ACK_HASH_MISMATCH".to_string(),
        });
    }
    let frame_by_previous = match verify_ack_hanko_with_authority(
        &frame_hanko,
        &frame_hash,
        &envelope.from_entity_id,
        authority,
        clock.entity_timestamp,
    ) {
        Ok(by_previous) => by_previous,
        Err(error) => return Ok(ack_rejected(error.to_string())),
    };
    // Their proof of the state this ack commits, kept as it arrived.
    //
    // Parity target: `storeCounterpartyDisputeHanko` in
    // core/account/consensus/incoming/ack-commit.ts.
    if let Some(dispute) = dispute {
        account.store_counterparty_dispute(dispute);
    }
    // Authentication, dispute binding and frame binding are now complete.
    // Consume the resident pending row instead of cloning its full candidate
    // and output body before `commit_from_ack` clears it.
    let pending = account.take_pending().ok_or_else(|| {
        StateError::TransitionFailed("ACCOUNT_PENDING_DISAPPEARED_DURING_ACK".to_string())
    })?;
    account.apply_consensus_effects(&pending.consensus_effects)?;
    let domain = pending.candidate.state().identity().domain().clone();
    let outputs_by_tx = std::sync::Arc::try_unwrap(pending.outputs_by_tx)
        .unwrap_or_else(|shared| shared.as_ref().clone());
    let mut events = vec![format!("✅ Frame {height} confirmed and committed")];
    account.commit_from_ack(
        pending.candidate,
        &pending.frame,
        pending.state_hash,
        frame_hanko,
        pending.hanko,
    );
    advance_counterparty_board_refresh(
        account,
        authority,
        height,
        &frame_hash,
        frame_by_previous,
        proof_by_previous,
    )?;
    let queued = queue_post_commit_auto_rebalance(
        account,
        owning_entity_is_hub,
        clock.entity_timestamp,
        "accountConsensus:ackAutoRebalance",
    )?;
    if queued > 0 {
        events.push(format!(
            "🔄 Auto-rebalance queued {queued} tx(s) after ACK commit"
        ));
    }
    Ok(AckOutcome::Committed {
        height,
        state_hash: pending.state_hash,
        events,
        committed_frame: Box::new(CommittedFrameEvidence {
            frame: pending.frame,
            state_hash: pending.state_hash,
            domain,
            outputs_by_tx,
            committed_via_new_frame: false,
        }),
    })
}

/// Apply one canonical `ack_frame` input in ACK-before-proposal order.
///
/// The phases mutate sequentially, exactly like TypeScript. A valid ACK is a
/// completed bilateral certificate and remains committed even when the bundled
/// proposal is invalid. Rolling it back would fork the two implementations at
/// the next height.
#[expect(
    clippy::too_many_arguments,
    reason = "the no-authority ACK+frame boundary keeps both ordered inputs and the transient owner role explicit; wrapping them would duplicate the canonical authority entrypoint"
)]
pub fn apply_incoming_ack_frame(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    envelope: &AccountInputEnvelope,
    clock: ReceiverClock,
    ack: IncomingAck,
    frame: IncomingFrame,
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
    owning_entity_is_hub: bool,
) -> Result<AckFrameOutcome, StateError> {
    apply_incoming_ack_frame_with_authority(
        account,
        identity,
        envelope,
        ack,
        frame,
        swap_market,
        IncomingFrameSecurityContext {
            clock,
            owning_entity_is_hub,
            peer_certified_board_authority: None,
            local_certified_board_authority: None,
        },
    )
}

pub fn apply_incoming_ack_frame_with_authority(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    envelope: &AccountInputEnvelope,
    ack: IncomingAck,
    frame: IncomingFrame,
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
    security: IncomingFrameSecurityContext<'_>,
) -> Result<AckFrameOutcome, StateError> {
    // Channel.ts emits one proposal and answers an exact retry with ACK only.
    // A bundled ACK is still peer-controlled evidence: authenticate it against
    // the known immediate predecessor before taking the duplicate-frame fast
    // path. Ignoring changed ACK bytes under an exact proposal would let a
    // valid frame hide a conflicting certificate.
    if frame.frame.height == account.current_height()
        && account
            .current()
            .is_some_and(|current| current.state_hash == frame.state_hash)
        && let Some(outcome) =
            classify_incoming_frame_without_mutation(account, identity, envelope, &frame, security)?
    {
        let Some(predecessor_height) = account.current_height().checked_sub(1) else {
            return Ok(AckFrameOutcome::Rejected {
                phase: AckFramePhase::Ack,
                reason: "ACCOUNT_INPUT_ACK_PREDECESSOR_HEIGHT_MISSING".to_string(),
            });
        };
        if predecessor_height == 0 || ack.height != predecessor_height {
            return Ok(AckFrameOutcome::Rejected {
                phase: AckFramePhase::Ack,
                reason: "ACCOUNT_INPUT_ACK_PREDECESSOR_HEIGHT_MISMATCH".to_string(),
            });
        }
        let replay_ack = apply_incoming_ack_with_authority_mode(
            account,
            envelope,
            security.clock,
            ack,
            security.peer_certified_board_authority,
            security.owning_entity_is_hub,
            true,
        )?;
        match replay_ack {
            AckOutcome::Accepted { .. } => {}
            AckOutcome::Rejected { reason } => {
                return Ok(AckFrameOutcome::Rejected {
                    phase: AckFramePhase::Ack,
                    reason,
                });
            }
            _ => {
                return Err(StateError::TransitionFailed(
                    "ACCOUNT_INPUT_ACK_REPLAY_MUTATION_INVARIANT".to_string(),
                ));
            }
        }
        return Ok(AckFrameOutcome::Replay {
            frame: Box::new(outcome),
        });
    }
    let ack = apply_incoming_ack_with_authority_mode(
        account,
        envelope,
        security.clock,
        ack,
        security.peer_certified_board_authority,
        security.owning_entity_is_hub,
        false,
    )?;
    if let AckOutcome::Rejected { reason } = &ack {
        return Ok(AckFrameOutcome::Rejected {
            phase: AckFramePhase::Ack,
            reason: reason.clone(),
        });
    }
    let frame = apply_incoming_frame_with_authority(
        account,
        identity,
        envelope,
        frame,
        swap_market,
        security,
    )?;
    Ok(AckFrameOutcome::Applied {
        ack: Box::new(ack),
        frame: Box::new(frame),
    })
}

#[cfg(test)]
mod authority_tests {
    use super::*;
    use crate::consensus::signing::{reset_test_sign_frame_calls, test_sign_frame_calls};
    use crate::verify_dispute_hanko_with_authority;
    use xln_rscore_hanko::{
        BoardDelays, BoardMember, SemanticClaim, build_single_signer_hanko, hash_hanko_board_claim,
    };

    fn board_hash(entity_id: [u8; 32], private_key: &[u8; 32]) -> [u8; 32] {
        let address = crate::address_of_private_key(private_key).expect("signer address");
        let mut member_entity = [0_u8; 32];
        member_entity[12..].copy_from_slice(&address);
        hash_hanko_board_claim(&SemanticClaim {
            entity_id,
            members: vec![BoardMember {
                entity_id: member_entity,
                weight: 2,
            }],
            threshold: 2,
            delays: BoardDelays::default(),
        })
    }

    #[test]
    fn duplicate_ack_reuses_verified_bytes_without_invoking_the_signer() {
        let private_key = [0x31_u8; 32];
        let digest = [0x47_u8; 32];
        let identity = SigningIdentity::lazy_from_key(
            private_key,
            "duplicate-ack",
            1,
            1,
            BoardDelays::default(),
        )
        .expect("identity");
        let persisted = identity.sign_frame(&digest).expect("initial ACK Hanko");
        reset_test_sign_frame_calls();
        let clock = ReceiverClock {
            entity_timestamp: 1_700_000_000_000,
            finalized_j_height: 0,
        };

        let reused = reusable_duplicate_ack_hanko(
            Some(&persisted),
            identity.entity_id(),
            &identity,
            &digest,
            7,
            clock,
            None,
        )
        .expect("verified cached Hanko");

        assert_eq!(reused, persisted);
        assert_eq!(test_sign_frame_calls(), 0);

        let missing = reusable_duplicate_ack_hanko(
            None,
            identity.entity_id(),
            &identity,
            &digest,
            7,
            clock,
            None,
        )
        .expect_err("missing cached Hanko must fail loud");
        assert_eq!(
            missing.to_string(),
            "ACCOUNT_SIGNING:DUPLICATE_ACK_LOCAL_COMMITTED_FRAME_HANKO_MISSING:height=7"
        );
        assert_eq!(test_sign_frame_calls(), 0);

        let corrupt = reusable_duplicate_ack_hanko(
            Some(&[0_u8]),
            identity.entity_id(),
            &identity,
            &digest,
            7,
            clock,
            None,
        )
        .expect_err("corrupt cached Hanko must fail loud");
        assert!(corrupt.to_string().starts_with(
            "ACCOUNT_SIGNING:DUPLICATE_ACK_LOCAL_COMMITTED_FRAME_HANKO_INVALID:height=7:"
        ));
        assert_eq!(test_sign_frame_calls(), 0);
    }

    #[test]
    fn duplicate_ack_accepts_local_previous_board_only_inside_grace_without_signing() {
        let current_key = [0x31_u8; 32];
        let previous_key = [0x32_u8; 32];
        let digest = [0x49_u8; 32];
        let registered_entity = [0x9c_u8; 32];
        let identity = SigningIdentity::from_key(
            current_key,
            "rotated-local",
            registered_entity,
            2,
            2,
            BoardDelays::default(),
        );
        let persisted = build_single_signer_hanko(
            &registered_entity,
            &digest,
            &previous_key,
            2,
            2,
            BoardDelays::default(),
        )
        .expect("previous local ACK Hanko");
        let valid_until = 1_700_604_800_u64;
        let local_authority = CertifiedBoardAuthority {
            entity_id: registered_entity,
            registered_board_hash: board_hash(registered_entity, &current_key),
            previous_board_hash: board_hash(registered_entity, &previous_key),
            previous_board_valid_until: valid_until,
            previous_board_hash_2: [0; 32],
            previous_board_valid_until_2: 0,
            board_epoch: 2,
        };
        let clock = |entity_timestamp| ReceiverClock {
            entity_timestamp,
            finalized_j_height: 0,
        };
        reset_test_sign_frame_calls();

        let reused = reusable_duplicate_ack_hanko(
            Some(&persisted),
            &registered_entity,
            &identity,
            &digest,
            7,
            clock(valid_until * 1_000 - 1),
            Some(&local_authority),
        )
        .expect("previous local board inside grace");
        assert_eq!(reused, persisted);
        assert_eq!(test_sign_frame_calls(), 0);

        for entity_timestamp in [valid_until * 1_000, (valid_until + 1) * 1_000] {
            let expired = reusable_duplicate_ack_hanko(
                Some(&persisted),
                &registered_entity,
                &identity,
                &digest,
                7,
                clock(entity_timestamp),
                Some(&local_authority),
            )
            .expect_err("expired previous local board must fail loud");
            assert!(expired.to_string().starts_with(
                "ACCOUNT_SIGNING:DUPLICATE_ACK_LOCAL_COMMITTED_FRAME_HANKO_INVALID:height=7:"
            ));
            assert_eq!(test_sign_frame_calls(), 0);
        }
    }

    #[test]
    fn a_registered_threshold_board_verifies_only_against_its_certified_hash() {
        let private_key = [0x31_u8; 32];
        let digest = [0x47_u8; 32];
        let registered_entity = [0x9a_u8; 32];
        let hanko = build_single_signer_hanko(
            &registered_entity,
            &digest,
            &private_key,
            2,
            2,
            BoardDelays::default(),
        )
        .expect("registered hanko");
        let registered_board_hash = board_hash(registered_entity, &private_key);

        assert!(matches!(
            verify_frame_hanko_with_authority(&hanko, &digest, &registered_entity, None),
            Err(StateError::BoardAuthorityUnavailable),
        ));
        verify_frame_hanko_with_authority(
            &hanko,
            &digest,
            &registered_entity,
            Some(&CertifiedBoardAuthority {
                entity_id: registered_entity,
                registered_board_hash,
                previous_board_hash: [0_u8; 32],
                previous_board_valid_until: 0,
                previous_board_hash_2: [0; 32],
                previous_board_valid_until_2: 0,
                board_epoch: 1,
            }),
        )
        .expect("certified current board");
        assert!(matches!(
            verify_frame_hanko_with_authority(
                &hanko,
                &digest,
                &registered_entity,
                Some(&CertifiedBoardAuthority {
                    entity_id: registered_entity,
                    registered_board_hash: [0x55_u8; 32],
                    previous_board_hash: [0_u8; 32],
                    previous_board_valid_until: 0,
                    previous_board_hash_2: [0; 32],
                    previous_board_valid_until_2: 0,
                    board_epoch: 1,
                }),
            ),
            Err(StateError::BoardAuthorityUnavailable),
        ));
        let wrong_peer = CertifiedBoardAuthority {
            entity_id: [0x54_u8; 32],
            registered_board_hash,
            previous_board_hash: [0_u8; 32],
            previous_board_valid_until: 0,
            previous_board_hash_2: [0; 32],
            previous_board_valid_until_2: 0,
            board_epoch: 1,
        };
        assert!(matches!(
            verify_frame_hanko_with_authority(
                &hanko,
                &digest,
                &registered_entity,
                Some(&wrong_peer),
            ),
            Err(StateError::BoardAuthorityCounterpartyMismatch { .. }),
        ));
    }

    #[test]
    fn historical_ack_and_dispute_accept_the_exact_previous_board_before_exclusive_expiry() {
        let current_key = [0x31_u8; 32];
        let previous_key = [0x32_u8; 32];
        let digest = [0x48_u8; 32];
        let registered_entity = [0x9b_u8; 32];
        let previous_hanko = build_single_signer_hanko(
            &registered_entity,
            &digest,
            &previous_key,
            2,
            2,
            BoardDelays::default(),
        )
        .expect("previous-board hanko");
        let activated_at_seconds = 1_700_000_000_u64;
        let valid_until = activated_at_seconds + 7 * 24 * 60 * 60;
        let authority = CertifiedBoardAuthority {
            entity_id: registered_entity,
            registered_board_hash: board_hash(registered_entity, &current_key),
            previous_board_hash: board_hash(registered_entity, &previous_key),
            previous_board_valid_until: valid_until,
            previous_board_hash_2: [0; 32],
            previous_board_valid_until_2: 0,
            board_epoch: 4,
        };

        let retired_twice = CertifiedBoardAuthority {
            previous_board_hash_2: authority.previous_board_hash,
            previous_board_valid_until_2: valid_until,
            previous_board_hash: [0x77; 32],
            previous_board_valid_until: valid_until + 100,
            ..authority
        };
        let boundary_ms = valid_until * 1_000;
        for authority in [authority, retired_twice] {
            let ack = |ms| {
                verify_ack_hanko_with_authority(
                    &previous_hanko,
                    &digest,
                    &registered_entity,
                    Some(&authority),
                    ms,
                )
            };
            let dispute = |ms, allow_previous| {
                verify_dispute_hanko_with_authority(
                    &previous_hanko,
                    &digest,
                    &registered_entity,
                    Some(&authority),
                    ms,
                    allow_previous,
                )
            };
            assert!(matches!(
                verify_frame_hanko_with_authority(
                    &previous_hanko,
                    &digest,
                    &registered_entity,
                    Some(&authority),
                ),
                Err(StateError::BoardAuthorityUnavailable),
            ));
            ack(boundary_ms - 1).expect("historical ACK inside grace");
            dispute(boundary_ms - 1, true).expect("historical proof inside grace");
            assert!(matches!(
                dispute(boundary_ms - 1, false),
                Err(StateError::BoardAuthorityUnavailable),
            ));
            // A later expiry on the other slot cannot extend this board's window.
            for ms in [boundary_ms, boundary_ms + 1_000] {
                assert!(matches!(
                    ack(ms),
                    Err(StateError::BoardAuthorityUnavailable),
                ));
                assert!(matches!(
                    dispute(ms, true),
                    Err(StateError::BoardAuthorityUnavailable),
                ));
            }
        }
        // A third rotation evicts this key even before its old expiry.
        let evicted = CertifiedBoardAuthority {
            previous_board_hash: [0x88; 32],
            previous_board_valid_until: valid_until + 200,
            previous_board_hash_2: retired_twice.previous_board_hash,
            previous_board_valid_until_2: retired_twice.previous_board_valid_until,
            ..authority
        };
        assert!(matches!(
            verify_ack_hanko_with_authority(
                &previous_hanko,
                &digest,
                &registered_entity,
                Some(&evicted),
                boundary_ms - 1,
            ),
            Err(StateError::BoardAuthorityUnavailable),
        ));
    }
}

#[cfg(test)]
mod rc10_credit_tests {
    use super::*;
    use crate::consensus::proposal::propose::{ProposalOutcome, propose_account_frame};
    use crate::credit_policy::{CreditMarket, CreditPolicy, CreditorContext};
    use crate::{
        AccountDisputeConfig, AccountDomain, AccountIdentity, AccountReplica, AccountState,
        AccountStateSeed, CounterpartyDispute, DeliveryMode, Delta, DepositoryAddress, EntityId,
        HtlcHashlock, HtlcLock, HtlcResolveOutcome, HtlcResolveTx, SwapMarketPolicy, SwapToken,
        TokenId, WatchSeed,
    };
    use num_bigint::BigInt;
    use sha3::{Digest as _, Keccak256};
    use std::sync::Arc;
    use xln_rscore_hanko::BoardDelays;
    use xln_rscore_protocol::{CanonicalNumber, CanonicalValue, TokenUsdAnchor};

    const SEED: &str = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";

    fn hex_id(bytes: &[u8; 32]) -> String {
        format!("0x{}", hex::encode(bytes))
    }

    fn text(v: impl Into<String>) -> CanonicalValue {
        CanonicalValue::String(v.into())
    }

    fn num(v: u64) -> CanonicalValue {
        CanonicalValue::Number(CanonicalNumber::try_from_u64(v).expect("number"))
    }

    fn obj(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
        CanonicalValue::Object(
            entries
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v))
                .collect(),
        )
    }

    fn creditor(limit: u32) -> Arc<CreditorContext> {
        Arc::new(CreditorContext {
            policy: CreditPolicy {
                usd_limit_minor: Some(limit.into()),
                token_hard_limits: [(1, BigInt::from(limit))].into(),
                max_quote_age_ms: 300_000,
                max_rebalance_fee_bps: 50,
            },
            market: Arc::new(CreditMarket {
                anchors: vec![TokenUsdAnchor {
                    token_id: 1,
                    decimals: 6,
                    usd_micros: 1_000_000,
                }],
                ..Default::default()
            }),
            timestamp: 2_000,
        })
    }

    struct Pair {
        left: AccountConsensus,
        left_id: SigningIdentity,
        left_entity: EntityId,
        right: AccountConsensus,
        right_id: SigningIdentity,
        right_entity: EntityId,
        envelope: AccountInputEnvelope,
    }

    fn make_pair(offdelta: i64, left_hold: i64, locks: Vec<HtlcLock>) -> Pair {
        let first = SigningIdentity::lazy_from_seed(SEED, "1", 1, 1, BoardDelays::default())
            .expect("identity 1");
        let second = SigningIdentity::lazy_from_seed(SEED, "2", 1, 1, BoardDelays::default())
            .expect("identity 2");
        let e1 = EntityId::parse(&hex_id(first.entity_id())).expect("e1");
        let e2 = EntityId::parse(&hex_id(second.entity_id())).expect("e2");
        let (left_entity, right_entity, left_id, right_id) = if e1.to_string() < e2.to_string() {
            (e1, e2, first, second)
        } else {
            (e2, e1, second, first)
        };
        let domain = AccountDomain::new(
            31_337,
            DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
        )
        .expect("domain");
        let watch_seed = WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed");
        let identity = AccountIdentity::new(
            domain.clone(),
            left_entity.clone(),
            right_entity.clone(),
            watch_seed.clone(),
        )
        .expect("identity");
        let delta = Delta::new(
            TokenId::new(1).expect("token"),
            BigInt::from(0),
            BigInt::from(0),
            BigInt::from(offdelta),
            BigInt::from(500_000),
            BigInt::from(500_000),
            BigInt::from(0),
            BigInt::from(0),
            BigInt::from(left_hold),
            BigInt::from(0),
        )
        .expect("delta");
        let dispute_config = AccountDisputeConfig::new(10, 10).expect("dispute config");
        let state = AccountState::restore_full(AccountStateSeed {
            identity,
            dispute_config,
            deltas: vec![delta],
            locks,
            j_nonce: 0,
            last_finalized_j_height: 0,
            carried: Default::default(),
            rebalance_fee_policies: Vec::new(),
            swap_offers: Vec::new(),
            lending_intents: Vec::new(),
            pulls: Vec::new(),
            settlement_workspace: None,
        })
        .expect("state");
        let left = AccountConsensus::new(
            AccountReplica::new(left_entity.clone(), state.clone()).expect("left"),
        );
        let right =
            AccountConsensus::new(AccountReplica::new(right_entity.clone(), state).expect("right"));
        let envelope = AccountInputEnvelope {
            from_entity_id: *left_id.entity_id(),
            to_entity_id: *right_id.entity_id(),
            domain,
            dispute_config,
            watch_seed: Some(watch_seed),
        };
        Pair {
            left,
            left_id,
            left_entity,
            right,
            right_id,
            right_entity,
            envelope,
        }
    }

    fn pull_id(route_hash: &str, leg: &str) -> String {
        format!(
            "0x{}",
            hex::encode(Keccak256::digest(
                format!("xln:cross-j:pull-id:v1:{route_hash}:{leg}").as_bytes()
            ))
        )
    }

    #[test]
    fn unsolicited_cross_j_credit_tx_above_cap_is_rejected_without_refusal_proof() {
        let mut pair = make_pair(0, 0, Vec::new());
        let expiry_ms = 120_000_u64;
        let source_deadline = expiry_ms / 1_000 + crate::cross_j_route::CROSS_J_LEG_MARGIN;
        let target_deadline = source_deadline + crate::cross_j_route::CROSS_J_LEG_MARGIN;
        let full_hash = format!("0x{}", hex::encode(Keccak256::digest([0xbb; 32])));
        let partial_root = format!("0x{}", "cc".repeat(32));
        let amount = BigInt::from(150);
        let dispute = || {
            obj(vec![
                ("leftResponseSeconds", num(10)),
                ("rightResponseSeconds", num(10)),
            ])
        };
        let mut route = crate::cross_j_route::canonical_route(&obj(vec![
            ("orderId", text("order-1")),
            ("makerEntityId", text(pair.left_entity.as_hex())),
            ("expiresAt", num(expiry_ms)),
            (
                "source",
                obj(vec![
                    (
                        "jurisdiction",
                        text(format!("stack:31337:0x{}", "88".repeat(20))),
                    ),
                    ("entityId", text(pair.left_entity.as_hex())),
                    ("counterpartyEntityId", text(pair.right_entity.as_hex())),
                    ("tokenId", num(1)),
                    ("amount", CanonicalValue::BigInt(amount.clone())),
                ]),
            ),
            (
                "target",
                obj(vec![
                    (
                        "jurisdiction",
                        text(format!("stack:31338:0x{}", "77".repeat(20))),
                    ),
                    ("entityId", text(format!("0x{}", "33".repeat(32)))),
                    (
                        "counterpartyEntityId",
                        text(format!("0x{}", "44".repeat(32))),
                    ),
                    ("tokenId", num(2)),
                    ("amount", CanonicalValue::BigInt(20.into())),
                ]),
            ),
            (
                "sourcePull",
                obj(vec![
                    ("pullId", text("pull-1")),
                    ("deadline", num(source_deadline)),
                    ("tokenId", num(1)),
                    ("amount", CanonicalValue::BigInt(amount.clone())),
                    ("signedAmount", CanonicalValue::BigInt(-amount.clone())),
                    ("fullHash", text(full_hash.clone())),
                    ("partialRoot", text(partial_root.clone())),
                ]),
            ),
            (
                "targetPull",
                obj(vec![
                    ("pullId", text("pull-2")),
                    ("deadline", num(target_deadline)),
                    ("tokenId", num(2)),
                    ("amount", CanonicalValue::BigInt(20.into())),
                    ("signedAmount", CanonicalValue::BigInt((-20).into())),
                    ("fullHash", text(full_hash.clone())),
                    ("partialRoot", text(partial_root.clone())),
                ]),
            ),
            ("sourceDisputeConfig", dispute()),
            ("targetDisputeConfig", dispute()),
            ("status", text("resting")),
            ("createdAt", num(1_000)),
            ("updatedAt", num(1_000)),
        ]))
        .expect("canonical route");
        let route_hash = crate::cross_j_route::text(&route, "routeHash")
            .expect("routeHash")
            .to_owned();
        if let CanonicalValue::Object(entries) = &mut route {
            for (name, leg) in [("sourcePull", "source"), ("targetPull", "target")] {
                if let CanonicalValue::Object(pull) =
                    &mut entries.iter_mut().find(|(k, _)| k == name).unwrap().1
                {
                    pull.iter_mut().find(|(k, _)| k == "pullId").unwrap().1 =
                        text(pull_id(&route_hash, leg));
                }
            }
        }
        let cross_j_offer = AccountTx::SwapOffer {
            offer_id: "order-1".into(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: amount.clone(),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: 20.into(),
            max_fee: 0.into(),
            min_net_receive: 20.into(),
            time_in_force: None,
            price_ticks: None,
            cross_jurisdiction: Some(route.clone()),
        };
        assert!(super::super::deadline::is_non_evictable_cross_j_credit_tx(
            &cross_j_offer
        ));
        assert!(is_incoming_credit_gated(&cross_j_offer));

        let lock = AccountTx::CrossPullLock {
            data: obj(vec![
                ("pullId", text(pull_id(&route_hash, "source"))),
                ("deadline", num(source_deadline)),
                ("tokenId", num(1)),
                ("amount", CanonicalValue::BigInt(-amount)),
                ("fullHash", text(full_hash)),
                ("partialRoot", text(partial_root)),
                (
                    "crossJurisdiction",
                    obj(vec![
                        ("orderId", text("order-1")),
                        ("routeHash", text(route_hash)),
                        ("leg", text("source")),
                        ("status", text("resting")),
                    ]),
                ),
                ("crossJurisdictionRoute", route),
            ]),
        };
        assert!(super::super::deadline::is_non_evictable_cross_j_credit_tx(
            &lock
        ));
        assert!(is_incoming_credit_gated(&lock));

        let market = Arc::new(SwapMarketPolicy::new(
            vec![
                SwapToken {
                    token_id: 1,
                    decimals: 6,
                    liquid: true,
                },
                SwapToken {
                    token_id: 2,
                    decimals: 6,
                    liquid: false,
                },
            ],
            Vec::new(),
        ));
        pair.left.admit_txs(vec![lock], "cross-j-cap").unwrap();
        let ProposalOutcome::Proposed(proposed) =
            propose_account_frame(&mut pair.left, &pair.left_id, 1_000, 10, &market).unwrap()
        else {
            panic!("expected proposed CrossPullLock frame");
        };
        pair.right.set_creditor_context(Some(creditor(100)));
        let outcome = apply_incoming_frame(
            &mut pair.right,
            &pair.right_id,
            &pair.envelope,
            ReceiverClock {
                entity_timestamp: 1_000,
                finalized_j_height: 10,
            },
            IncomingFrame {
                frame: proposed.frame,
                state_hash: proposed.state_hash,
                frame_hanko: Some(proposed.hanko),
                dispute: None,
            },
            &market,
            true,
        )
        .unwrap();
        assert!(
            matches!(&outcome, IncomingOutcome::Rejected { reason }
                if reason.contains("ACCOUNT_CREDIT_POLICY_")),
            "expected Rejected without refusal proof, got {outcome:?}"
        );
    }

    #[test]
    fn incoming_multi_tx_intermediate_step_credit_breach_is_rejected() {
        let hashlock_hex = format!("0x{}", "ab".repeat(32));
        let lock = HtlcLock::restore(
            hashlock_hex.clone(),
            HtlcHashlock::parse(&hashlock_hex).expect("hashlock"),
            BigInt::from(1_500),
            5,
            BigInt::from(100),
            TokenId::new(1).expect("token"),
            Side::Left,
            1,
            1,
            None,
        )
        .expect("expired lock");
        // Initial Left debt: offdelta(-50) + left_hold(100) = 150.
        let mut pair = make_pair(-50, 100, vec![lock]);
        let market = Arc::new(SwapMarketPolicy::new(
            vec![
                SwapToken {
                    token_id: 1,
                    decimals: 6,
                    liquid: true,
                },
                SwapToken {
                    token_id: 2,
                    decimals: 6,
                    liquid: false,
                },
            ],
            Vec::new(),
        ));
        let resolve = AccountTx::HtlcResolve(HtlcResolveTx {
            lock_id: hashlock_hex,
            outcome: HtlcResolveOutcome::Error {
                reason: Some("timeout".into()),
            },
        });
        let payment = AccountTx::DirectPayment {
            token_id: TokenId::new(1).expect("token"),
            amount: BigInt::from(60),
            route: vec![pair.right_entity.as_hex().to_owned()],
            description: None,
            from_entity_id: pair.left_entity.as_hex().to_owned(),
            to_entity_id: pair.right_entity.as_hex().to_owned(),
            delivery_mode: DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        };
        let exec_ctx =
            AccountExecutionContext::with_market(2_000, 2_000, 10, 0, 10, market.clone());
        let mut execution = execute_window(
            pair.left.replica(),
            Side::Left,
            vec![resolve, payment],
            &[],
            &exec_ctx,
            true,
            None,
        )
        .unwrap();
        assert_eq!(
            execution.applied.len(),
            2,
            "expected both txs applied in one frame"
        );
        let account_state_root = execution.candidate.refresh_account_state_root().unwrap();
        let frame = AccountFrame {
            height: 1,
            timestamp: 2_000,
            j_height: 10,
            txs: execution.applied,
            prev_frame_hash: pair.left.prev_frame_hash(),
            account_state_root,
        };
        let state_hash = frame.hash().unwrap();
        let (_, frame_hanko) = pair.left_id.sign_frame_with_raw(&state_hash).unwrap();
        // Cap is 100. Overall debt drops 150 -> 110, but step 2 jumps 50 -> 110 > 100.
        pair.right.set_creditor_context(Some(creditor(100)));
        let outcome = apply_incoming_frame(
            &mut pair.right,
            &pair.right_id,
            &pair.envelope,
            ReceiverClock {
                entity_timestamp: 2_000,
                finalized_j_height: 10,
            },
            IncomingFrame {
                frame,
                state_hash,
                frame_hanko: Some(frame_hanko),
                dispute: None,
            },
            &market,
            true,
        )
        .unwrap();
        assert!(
            matches!(&outcome, IncomingOutcome::Rejected { reason }
                if reason == "ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:risk=110:limit=100"),
            "expected Rejected on intermediate step breach, got {outcome:?}"
        );
    }

    fn make_cross_j_txs(left: &EntityId, right: &EntityId) -> (AccountTx, AccountTx) {
        let expiry_ms = 120_000_u64;
        let source_deadline = expiry_ms / 1_000 + crate::cross_j_route::CROSS_J_LEG_MARGIN;
        let target_deadline = source_deadline + crate::cross_j_route::CROSS_J_LEG_MARGIN;
        let full_hash = format!("0x{}", hex::encode(Keccak256::digest([0xbb; 32])));
        let partial_root = format!("0x{}", "cc".repeat(32));
        let amount = BigInt::from(150);
        let want_amount = BigInt::from(30);
        let dispute = || {
            obj(vec![
                ("leftResponseSeconds", num(10)),
                ("rightResponseSeconds", num(10)),
            ])
        };
        let mut route = crate::cross_j_route::canonical_route(&obj(vec![
            ("orderId", text("order-1")),
            ("makerEntityId", text(left.as_hex())),
            ("expiresAt", num(expiry_ms)),
            (
                "source",
                obj(vec![
                    (
                        "jurisdiction",
                        text(format!("stack:31337:0x{}", "88".repeat(20))),
                    ),
                    ("entityId", text(left.as_hex())),
                    ("counterpartyEntityId", text(right.as_hex())),
                    ("tokenId", num(1)),
                    ("amount", CanonicalValue::BigInt(amount.clone())),
                ]),
            ),
            (
                "target",
                obj(vec![
                    (
                        "jurisdiction",
                        text(format!("stack:31338:0x{}", "77".repeat(20))),
                    ),
                    ("entityId", text(format!("0x{}", "33".repeat(32)))),
                    (
                        "counterpartyEntityId",
                        text(format!("0x{}", "44".repeat(32))),
                    ),
                    ("tokenId", num(2)),
                    ("amount", CanonicalValue::BigInt(want_amount.clone())),
                ]),
            ),
            (
                "sourcePull",
                obj(vec![
                    ("pullId", text("pull-1")),
                    ("deadline", num(source_deadline)),
                    ("tokenId", num(1)),
                    ("amount", CanonicalValue::BigInt(amount.clone())),
                    ("signedAmount", CanonicalValue::BigInt(-amount.clone())),
                    ("fullHash", text(full_hash.clone())),
                    ("partialRoot", text(partial_root.clone())),
                ]),
            ),
            (
                "targetPull",
                obj(vec![
                    ("pullId", text("pull-2")),
                    ("deadline", num(target_deadline)),
                    ("tokenId", num(2)),
                    ("amount", CanonicalValue::BigInt(want_amount.clone())),
                    ("signedAmount", CanonicalValue::BigInt(-want_amount.clone())),
                    ("fullHash", text(full_hash.clone())),
                    ("partialRoot", text(partial_root.clone())),
                ]),
            ),
            ("sourceDisputeConfig", dispute()),
            ("targetDisputeConfig", dispute()),
            ("status", text("resting")),
            ("createdAt", num(1_000)),
            ("updatedAt", num(1_000)),
        ]))
        .expect("canonical route");
        let route_hash = crate::cross_j_route::text(&route, "routeHash")
            .expect("routeHash")
            .to_owned();
        if let CanonicalValue::Object(entries) = &mut route {
            for (name, leg) in [("sourcePull", "source"), ("targetPull", "target")] {
                if let CanonicalValue::Object(pull) =
                    &mut entries.iter_mut().find(|(k, _)| k == name).unwrap().1
                {
                    pull.iter_mut().find(|(k, _)| k == "pullId").unwrap().1 =
                        text(pull_id(&route_hash, leg));
                }
            }
        }
        let cross_j_offer = AccountTx::SwapOffer {
            offer_id: "order-1".into(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: amount.clone(),
            want_token_id: 2,
            want_token_decimals: 6,
            want_amount: want_amount.clone(),
            max_fee: 0.into(),
            min_net_receive: want_amount,
            time_in_force: None,
            price_ticks: None,
            cross_jurisdiction: Some(route.clone()),
        };
        let lock = AccountTx::CrossPullLock {
            data: obj(vec![
                ("pullId", text(pull_id(&route_hash, "source"))),
                ("deadline", num(source_deadline)),
                ("tokenId", num(1)),
                ("amount", CanonicalValue::BigInt(-amount)),
                ("fullHash", text(full_hash)),
                ("partialRoot", text(partial_root)),
                (
                    "crossJurisdiction",
                    obj(vec![
                        ("orderId", text("order-1")),
                        ("routeHash", text(route_hash)),
                        ("leg", text("source")),
                        ("status", text("resting")),
                    ]),
                ),
                ("crossJurisdictionRoute", route),
            ]),
        };
        (cross_j_offer, lock)
    }

    #[test]
    fn execute_window_isolates_evictable_credit_from_cross_j_while_batching_cross_j_pair() {
        let pair = make_pair(0, 0, Vec::new());
        let (cross_j_offer, lock) = make_cross_j_txs(&pair.left_entity, &pair.right_entity);
        let payment = AccountTx::DirectPayment {
            token_id: TokenId::new(1).expect("token"),
            amount: BigInt::from(10),
            route: vec![pair.right_entity.as_hex().to_owned()],
            description: None,
            from_entity_id: pair.left_entity.as_hex().to_owned(),
            to_entity_id: pair.right_entity.as_hex().to_owned(),
            delivery_mode: DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        };
        let market = Arc::new(SwapMarketPolicy::new(
            vec![
                SwapToken {
                    token_id: 1,
                    decimals: 6,
                    liquid: true,
                },
                SwapToken {
                    token_id: 2,
                    decimals: 6,
                    liquid: false,
                },
            ],
            Vec::new(),
        ));
        let exec_ctx = AccountExecutionContext::with_market(1_000, 1_000, 10, 0, 10, market);

        let mixed = execute_window(
            pair.left.replica(),
            Side::Left,
            vec![lock.clone(), payment.clone()],
            &[],
            &exec_ctx,
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            mixed.applied.len(),
            1,
            "expected CrossPullLock isolated alone"
        );
        assert!(matches!(mixed.applied[0], AccountTx::CrossPullLock { .. }));
        assert_eq!(
            mixed.unreached,
            vec![payment],
            "expected direct_payment deferred"
        );
        assert!(mixed.dropped.is_empty());

        let paired = execute_window(
            pair.left.replica(),
            Side::Left,
            vec![lock, cross_j_offer],
            &[],
            &exec_ctx,
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            paired.applied.len(),
            2,
            "expected [cross_pull_lock, swap_offer(crossJ)] batched together, dropped={:?}",
            paired.dropped
        );
        assert!(matches!(paired.applied[0], AccountTx::CrossPullLock { .. }));
        assert!(matches!(paired.applied[1], AccountTx::SwapOffer { .. }));
        assert!(paired.unreached.is_empty());
    }

    #[test]
    fn withdraw_refused_frame_keeps_mixed_cross_j_and_evictable_credit_pending() {
        let pair = make_pair(0, 0, Vec::new());
        let mut replica = pair.left.replica().clone();
        replica.set_clause_evaluator([0x77; 20]);
        let mut left = AccountConsensus::new(replica);
        let (_, lock) = make_cross_j_txs(&pair.left_entity, &pair.right_entity);
        let payment = AccountTx::DirectPayment {
            token_id: TokenId::new(1).expect("token"),
            amount: BigInt::from(10),
            route: vec![pair.right_entity.as_hex().to_owned()],
            description: None,
            from_entity_id: pair.left_entity.as_hex().to_owned(),
            to_entity_id: pair.right_entity.as_hex().to_owned(),
            delivery_mode: DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        };
        let body = super::super::refused_frame::committed_body(&left)
            .unwrap()
            .expect("proof body");
        let id = left.replica().state().identity().clone();
        let pending_draft = crate::consensus::replica::DisputeDraft::unsigned(&id, body, 1, true);
        left.replace_dispute_draft(pending_draft.clone(), 2);
        let mut candidate = left.replica().clone();
        let account_state_root = candidate.refresh_account_state_root().unwrap();
        let frame = AccountFrame {
            height: 1,
            timestamp: 1_000,
            j_height: 10,
            txs: vec![lock, payment],
            prev_frame_hash: left.prev_frame_hash(),
            account_state_root,
        };
        let state_hash = frame.hash().unwrap();
        left.set_pending(crate::consensus::replica::PendingFrame {
            frame,
            state_hash,
            hanko: vec![0xaa],
            candidate,
            outputs_by_tx: Arc::new(Vec::new()),
            consensus_effects: Vec::new(),
            bundled_ack: None,
            proposal_dispute: Some(pending_draft),
        });
        let proof = CounterpartyDispute {
            hanko: None,
            hash: [0x22; 32],
            proof_body_hash: body,
            nonce: 2,
            proposer_is_left: true,
        };
        let outcome = super::super::refused_frame::withdraw_refused_frame(
            &mut left,
            &proof,
            ReceiverClock {
                entity_timestamp: 100_000,
                finalized_j_height: 10,
            },
        )
        .unwrap();
        assert!(
            outcome.is_none(),
            "mixed [cross_pull_lock, direct_payment] frame must not withdraw on peer refusal"
        );
        assert!(left.pending().is_some());
    }

    #[test]
    fn withdraw_refused_frame_withdraws_left_non_credit_frame_when_below_own() {
        let pair = make_pair(0, 0, Vec::new());
        let mut replica = pair.left.replica().clone();
        replica.set_clause_evaluator([0x77; 20]);
        let mut left = AccountConsensus::new(replica);
        let body = super::super::refused_frame::committed_body(&left)
            .unwrap()
            .expect("proof body");
        let id = left.replica().state().identity().clone();
        let pending_draft = crate::consensus::replica::DisputeDraft::unsigned(&id, body, 1, true);
        let higher_own = crate::consensus::replica::DisputeDraft::unsigned(&id, body, 2, true);
        left.replace_dispute_draft(higher_own, 3);
        let mut candidate = left.replica().clone();
        let account_state_root = candidate.refresh_account_state_root().unwrap();
        let clear = AccountTx::SettleTransition {
            data: obj(vec![("kind", text("clear"))]),
        };
        let frame = AccountFrame {
            height: 1,
            timestamp: 1_000,
            j_height: 10,
            txs: vec![clear],
            prev_frame_hash: left.prev_frame_hash(),
            account_state_root,
        };
        let state_hash = frame.hash().unwrap();
        left.set_pending(crate::consensus::replica::PendingFrame {
            frame,
            state_hash,
            hanko: vec![0xaa],
            candidate,
            outputs_by_tx: Arc::new(Vec::new()),
            consensus_effects: Vec::new(),
            bundled_ack: None,
            proposal_dispute: Some(pending_draft),
        });
        let proof = CounterpartyDispute {
            hanko: None,
            hash: [0x11; 32],
            proof_body_hash: body,
            nonce: 3,
            proposer_is_left: true,
        };
        let outcome = super::super::refused_frame::withdraw_refused_frame(
            &mut left,
            &proof,
            ReceiverClock {
                entity_timestamp: 100_000,
                finalized_j_height: 10,
            },
        )
        .unwrap();
        assert!(
            matches!(outcome, Some(StandaloneInputOutcome::Withdrawn { evicted_txs, .. }) if evicted_txs.is_empty()),
            "expected Side::Left non-credit pending frame below own proof to withdraw"
        );
        assert!(left.pending().is_none());
    }
}
