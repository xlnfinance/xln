//! The authoritative account store: replicas the engine itself drives.
//!
//! The engine owns Account mempools, frames and signatures. Its commitment is
//! the canonical radix-16 Patricia tree keyed by account id, with the Entity's
//! Account leaf as each value digest.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, OnceLock};

use num_bigint::BigInt;
use xln_rscore_engine::cross_j_route::OpeningRefusal;
use xln_rscore_engine::{
    AccountConsensus, AccountDomain, AccountEnvelope, AccountFrame, AccountIdentity,
    AccountInputEnvelope, AccountOutput, AccountReplica, AccountState, AccountTx, AckFrameOutcome,
    AckFramePhase, AckOutcome, BoardDelays, BoardHankoRefreshInput, CertifiedBoardAuthority,
    CommittedFrameEvidence, CounterpartyDispute, Disposition, EndedOpening, IncomingAck,
    IncomingFrame, IncomingFrameSecurityContext, IncomingOutcome, ProposalOutcome, Side,
    SignedIncomingFrame, SigningIdentity, StandaloneInputOutcome, StateError,
    apply_board_hanko_refresh, apply_incoming_ack_frame_with_authority,
    apply_incoming_ack_with_authority, apply_incoming_frame_after_precheck,
    apply_standalone_dispute, canonical_tx_digest, classify_incoming_frame_without_mutation,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use crate::checkpoint::AccountRestore;
use crate::{AccountId, AccountResponseObligation, AccountSeed, BatchError};

/// What arrives for one account. `AckFrame` is the only proposal-carrying
/// input. Its ACK is optional; when present, the two phases execute ACK-first:
/// a valid ACK commits even if the bundled proposal is rejected, matching the
/// TypeScript bilateral machine.
#[derive(Clone, Debug)]
pub enum AccountInputKind {
    Ack(IncomingAck),
    AckFrame {
        ack: Option<IncomingAck>,
        frame: Box<IncomingFrame>,
    },
    Dispute(CounterpartyDispute),
    BoardHankoRefresh(BoardHankoRefreshInput),
}

#[derive(Clone, Debug)]
pub struct AccountInput {
    pub envelope: AccountInputEnvelope,
    pub kind: AccountInputKind,
}

#[derive(Clone, Debug)]
pub struct AccountInputRow {
    pub operation_index: u64,
    pub account_id: AccountId,
    /// Trusted owner policy used only when this exact row is an authenticated
    /// H=1 proposal for an Account absent from the resident forest.
    pub genesis_policy: Option<crate::EntityAccountGenesisPolicy>,
    /// Exact current board hash certified by the parent Entity for the peer.
    /// It is local verification context, never copied from the Account input envelope.
    pub certified_board_authority: AccountInputBoardAuthority,
    /// Exact current/previous board record certified by the parent Entity for
    /// the Account owner. Duplicate-frame ACK reuse authenticates this local
    /// historical Hanko independently of the peer authority above.
    pub local_certified_board_authority: AccountInputBoardAuthority,
    pub input: AccountInput,
}

/// Parent-resolved board authority for one untrusted Account input.
///
/// `Unresolved` is deliberately distinct from `Lazy`: absence in peer bytes
/// proves nothing about registration. Only the parent Entity registry may
/// turn it into `Lazy` or `Certified`, and Account execution fails loudly if
/// that resolution step was skipped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccountInputBoardAuthority {
    Unresolved,
    Lazy,
    Certified(CertifiedBoardAuthority),
}

impl AccountInputBoardAuthority {
    pub(crate) fn certified(&self) -> Result<Option<&CertifiedBoardAuthority>, BatchError> {
        match self {
            Self::Unresolved => Err(BatchError::BoardAuthorityUnresolved),
            Self::Lazy => Ok(None),
            Self::Certified(authority) => Ok(Some(authority)),
        }
    }
}

/// Parent Entity authority lookup. Implementations resolve only from the
/// Entity-certified registry keyed by the peer; AccountInput bytes never
/// participate in this decision.
pub trait CertifiedBoardAuthorityResolver {
    type Error;

    fn resolve_certified_board(
        &self,
        peer_entity_id: &[u8; 32],
    ) -> Result<AccountInputBoardAuthority, Self::Error>;
}

impl AccountInputRow {
    pub fn resolve_certified_boards<R>(&mut self, resolver: &R) -> Result<(), R::Error>
    where
        R: CertifiedBoardAuthorityResolver,
    {
        self.certified_board_authority =
            resolver.resolve_certified_board(&self.input.envelope.from_entity_id)?;
        self.local_certified_board_authority =
            resolver.resolve_certified_board(&self.input.envelope.to_entity_id)?;
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub enum AccountInputVerdict {
    FrameCommitted {
        height: u64,
        state_hash: [u8; 32],
        /// Raw owner signature paired with `ack_hanko`, retained only until
        /// the parent Entity builds this Runtime frame's signature manifest.
        ack_signature: [u8; 65],
        ack_hanko: Vec<u8>,
        ack_dispute_signature: Option<[u8; 65]>,
        ack_dispute_hanko: Option<Vec<u8>>,
        /// Exactly what the committed transactions said they did. The Entity
        /// frame hashes these strings, so a publisher that re-derived them
        /// would be signing its own guess.
        events: Vec<String>,
        rolled_back: Option<xln_rscore_engine::RolledBackProposal>,
        committed_frame: Box<CommittedFrameEvidence>,
        /// The recovery proof the acknowledgement this frame produced carries,
        /// so the publisher can send it without reading the account back.
        ack_dispute: Option<xln_rscore_engine::DisputeDraft>,
    },
    FrameCollisionIgnored {
        height: u64,
        /// What this side still holds while it waits to be acknowledged. The
        /// publisher names the count in an event the Entity frame commits.
        queued: usize,
    },
    FrameDuplicate {
        height: u64,
        state_hash: [u8; 32],
        ack_hanko: Vec<u8>,
        ack_dispute: Option<xln_rscore_engine::DisputeDraft>,
    },
    FrameStale {
        height: u64,
        current_height: u64,
    },
    FrameDisputeRequired {
        reason: String,
        evidence_secrets: Vec<xln_rscore_engine::HtlcEvidenceSecret>,
        signed_frame: SignedIncomingFrame,
    },
    /// Our proof of the committed state that lets the peer withdraw a frame
    /// which came too late. The parent Entity certifies `proof` and sends `input`.
    FrameRefused {
        events: Vec<String>,
        proof: Box<xln_rscore_engine::CounterpartyDispute>,
        signature: Box<[u8; 65]>,
        /// The head that this refusal signed once more, for our next frame.
        head: Option<Box<xln_rscore_engine::SignedHead>>,
        input: Box<AccountInput>,
        /// See `ProposalRow::ended_openings`.
        ended_openings: Vec<EndedOpening>,
    },
    FrameRejected {
        reason: String,
    },
    AckCommitted {
        height: u64,
        state_hash: [u8; 32],
        /// The pending frame's own events, released on the same ACK as its
        /// outputs.
        events: Vec<String>,
        committed_frame: Box<CommittedFrameEvidence>,
    },
    AckAccepted {
        height: u64,
    },
    AckStale {
        height: u64,
        current_height: u64,
    },
    AckRejected {
        reason: String,
    },
    AckFrameApplied {
        ack: Box<AccountInputVerdict>,
        frame: Box<AccountInputVerdict>,
    },
    AckFrameRejected {
        phase: AckFramePhase,
        reason: String,
    },
    DisputeApplied {
        events: Vec<String>,
        /// The proof refused our pending frame, so nothing waits for an answer.
        pending_frame_withdrawn: bool,
        failed_direct_payments: Vec<(AccountTx, String)>,
        failed_htlc_locks: Vec<FailedHtlcLockRow>,
        /// See `ProposalRow::ended_openings`.
        ended_openings: Vec<EndedOpening>,
    },
    DisputeRejected {
        reason: String,
    },
    BoardHankoRefreshApplied {
        events: Vec<String>,
    },
    BoardHankoRefreshRejected {
        reason: String,
    },
    /// The Account closed for a dispute, so nothing in this input counts. The
    /// Entity still commits the input and names it in `event`.
    FrozenDropped {
        event: String,
        /// The same words once a dispute started: its start takes the sent frame, whose work `event` lists.
        event_after_start: Option<String>,
    },
    /// The account is not in this engine, or its transition faulted. The
    /// runtime decides what to do; the engine never guesses.
    Failed(String),
}

#[derive(Clone, Debug)]
pub struct AccountInputResult {
    pub operation_index: u64,
    pub account_id: AccountId,
    pub verdict: AccountInputVerdict,
    /// Exact transient readiness after this input, before the next input for
    /// the same Account. Entity consumes it in accepted input order; it is
    /// neither persisted nor replaced by the final per-Account work index.
    pub rebalance_work_after_input: bool,
    /// What this input makes the Account owe in this Entity frame. An empty
    /// obligation cancels an earlier one; `None` keeps it. No response bytes or
    /// durable state live here.
    pub response: Option<AccountResponseObligation>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountAdmissionVerdict {
    Admitted { count: usize },
    Rejected { code: String, message: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountAdmissionResult {
    pub operation_index: u64,
    pub account_id: AccountId,
    pub verdict: AccountAdmissionVerdict,
}

/// One attempt to propose, whether or not it produced a frame. A window where
/// every transaction was rejected still moves the account — the mempool is
/// part of the leaf — so the attempt is reported with no frame rather than
/// not reported at all, or the two engines would silently disagree about a
/// tree they both changed.
#[derive(Clone)]
pub struct ProposalRow {
    pub account_id: AccountId,
    /// Exact Entity-local AccountInput authored by Account consensus. Runtime
    /// may add only the destination signer/runtime route; it must never
    /// reconstruct domain, dispute config, watch seed, ACK or proposal bytes.
    pub outbound_input: Option<AccountInput>,
    /// The signed frame, absent when nothing survived the window.
    ///
    /// It carries no outputs: what the frame produced is released with the
    /// peer's ack, never before.
    pub proposed: Option<ProposedRow>,
    /// Every transaction the window could not include, named by the digest of
    /// its canonical form. A count would say that something was dropped
    /// without saying what, which is not enough to compare two engines.
    pub dropped: Vec<DroppedRow>,
    /// Non-retryable HTLC locks the parent Entity must resolve in this same
    /// Entity frame. The exact hashlock and rejection reason are Account
    /// outputs; the parent must not infer them from a digest or log string.
    pub failed_htlc_locks: Vec<FailedHtlcLockRow>,
    pub failed_direct_payments: Vec<(AccountTx, String)>,
    /// Draws that no frame carries, so the bank must free their loans.
    pub refused_lending_draws: Vec<AccountTx>,
    /// The orders whose lock left this Account for good before it opened anything, and why. The
    /// parent Entity ends them in this same Entity frame.
    pub ended_openings: Vec<EndedOpening>,
}

/// The frame an attempt produced.
#[derive(Clone)]
pub struct ProposedRow {
    /// Certification needs only the signed frame height. The complete frame
    /// already lives in `ProposalRow::outbound_input`; retaining it here made
    /// a second full copy of every proposed Account transaction vector.
    pub frame_height: u64,
    pub state_hash: [u8; 32],
    /// Raw owner signature paired with `hanko`, for the parent Entity's
    /// manifest. It is ephemeral and never changes the Account wire shape.
    pub signature: [u8; 65],
    pub hanko: Vec<u8>,
    /// Ephemeral worker-authored dispute witness for the parent Entity
    /// manifest. It never enters the Account replica or durable leaf.
    pub dispute_signature: Option<[u8; 65]>,
    pub dispute_hanko: Option<Vec<u8>>,
    /// The recovery proof the proposal travels with, when it carries one.
    pub dispute: Option<xln_rscore_engine::DisputeDraft>,
    /// The proposal status strings the Entity frame commits.
    pub events: Vec<String>,
    /// Sole exact effect representation in `frame.txs` order. The process
    /// encoder streams its existing flat wire field from these rows; resident
    /// Entity does not release proposal effects before acknowledgement.
    pub outputs_by_tx: Arc<Vec<Vec<AccountOutput>>>,
    /// Present when this proposal also carries the acknowledgement this side
    /// owed, which makes it a `ack_frame` on the wire.
    pub bundled_ack: Option<xln_rscore_engine::OutboundAck>,
}

impl ProposalRow {
    /// Borrow the exact frame carried to the counterparty.
    pub fn incoming_ref(&self) -> Option<&xln_rscore_engine::IncomingFrame> {
        match &self.outbound_input.as_ref()?.kind {
            AccountInputKind::AckFrame { frame, .. } => Some(frame),
            AccountInputKind::Ack(_)
            | AccountInputKind::Dispute(_)
            | AccountInputKind::BoardHankoRefresh(_) => None,
        }
    }

    /// The frame as the counterparty receives it, or `None` when the attempt
    /// produced none.
    pub fn incoming(&self) -> Option<xln_rscore_engine::IncomingFrame> {
        self.incoming_ref().cloned()
    }
}

/// One transaction the proposal window rejected.
#[derive(Clone)]
pub struct DroppedRow {
    pub index: usize,
    pub tx_digest: [u8; 32],
    pub code: &'static str,
    pub message: String,
    pub disposition: Disposition,
}

#[derive(Clone, Debug)]
pub struct FailedHtlcLockRow {
    pub hashlock: [u8; 32],
    pub lock_id: String,
    pub reason: String,
    pub upstream_resolution: Option<UpstreamHtlcResolutionRow>,
}

#[derive(Clone, Debug)]
pub struct UpstreamHtlcResolutionRow {
    pub account_id: AccountId,
    pub lock_id: String,
    pub reason: String,
}

fn failed_direct_payments(dropped: &[xln_rscore_engine::DroppedTx]) -> Vec<(AccountTx, String)> {
    dropped
        .iter()
        .filter(|drop| {
            matches!(drop.tx, AccountTx::DirectPayment { .. })
                && drop.disposition == xln_rscore_engine::Disposition::Removed
        })
        .map(|drop| (drop.tx.clone(), drop.rejection.message()))
        .collect()
}

fn drawn_loan(tx: &AccountTx) -> Option<&str> {
    match tx {
        AccountTx::LendingDisburse { loan_id, .. } => Some(loan_id),
        _ => None,
    }
}

/// A second copy of a draw that is claimed or signed frees nothing.
/// Parity target: `applyRejectedLendingDraws`.
fn refused_lending_draws(
    dropped: &[xln_rscore_engine::DroppedTx],
    account: &AccountConsensus,
) -> Vec<AccountTx> {
    let signed = account
        .pending()
        .map(|pending| pending.frame.txs.as_slice())
        .unwrap_or_default();
    dropped
        .iter()
        .filter(|drop| drop.disposition == Disposition::Removed)
        .filter(|drop| {
            drawn_loan(&drop.tx).is_some_and(|loan| {
                account.replica().state().lending_claim(loan).is_none()
                    && !signed.iter().any(|tx| drawn_loan(tx) == Some(loan))
            })
        })
        .map(|drop| drop.tx.clone())
        .collect()
}

fn failed_htlc_locks(dropped: &[xln_rscore_engine::DroppedTx]) -> Vec<FailedHtlcLockRow> {
    dropped
        .iter()
        .filter_map(|dropped| match (&dropped.tx, dropped.disposition) {
            (
                xln_rscore_engine::AccountTx::HtlcLock(lock),
                xln_rscore_engine::Disposition::Removed,
            ) => Some(FailedHtlcLockRow {
                hashlock: *lock.hashlock.bytes(),
                lock_id: lock.lock_id.clone(),
                reason: dropped.rejection.message(),
                upstream_resolution: None,
            }),
            _ => None,
        })
        .collect()
}

fn ended_openings(dropped: &[xln_rscore_engine::DroppedTx]) -> Vec<EndedOpening> {
    dropped
        .iter()
        .filter_map(xln_rscore_engine::DroppedTx::ended_opening)
        .collect()
}

fn dropped_rows(
    account_id: AccountId,
    dropped: &[xln_rscore_engine::DroppedTx],
) -> Result<Vec<DroppedRow>, BatchError> {
    static PROFILE_DROPS: OnceLock<bool> = OnceLock::new();
    let profile_drops = *PROFILE_DROPS
        .get_or_init(|| std::env::var("XLN_RSCORE_PROFILE_ENTITY").as_deref() == Ok("1"));
    dropped
        .iter()
        .map(|dropped| {
            let row = DroppedRow {
                index: dropped.index,
                tx_digest: canonical_tx_digest(&dropped.tx)
                    .map_err(|error| state_error(account_id, &error))?,
                code: dropped.rejection.code(),
                message: dropped.rejection.message(),
                disposition: dropped.disposition,
            };
            if profile_drops {
                let (kind, operation_id) = match &dropped.tx {
                    AccountTx::SwapOffer { offer_id, .. } => ("swapOffer", offer_id.as_str()),
                    AccountTx::SwapResolve { offer_id, .. } => ("swapResolve", offer_id.as_str()),
                    AccountTx::SwapCancelRequest { offer_id } => {
                        ("swapCancel", offer_id.as_str())
                    }
                    AccountTx::HtlcLock(lock) => ("htlcLock", lock.lock_id.as_str()),
                    AccountTx::HtlcResolve(resolve) => ("htlcResolve", resolve.lock_id.as_str()),
                    _ => ("other", "-"),
                };
                eprintln!(
                    "RSCORE_ACCOUNT_TX_DROPPED account={} kind={} operationId={} code={} disposition={:?}",
                    account_id, kind, operation_id, row.code, row.disposition,
                );
            }
            Ok(row)
        })
        .collect()
}

fn outgoing_envelope(account: &AccountConsensus) -> AccountInputEnvelope {
    let replica = account.replica();
    AccountInputEnvelope {
        from_entity_id: *replica.owner().as_bytes(),
        to_entity_id: *replica.counterparty().as_bytes(),
        domain: replica.state().identity().domain().clone(),
        dispute_config: replica.state().dispute_config(),
        watch_seed: Some(replica.state().identity().watch_seed().clone()),
    }
}

fn dispute_input(
    draft: &xln_rscore_engine::DisputeDraft,
) -> xln_rscore_engine::CounterpartyDispute {
    xln_rscore_engine::CounterpartyDispute {
        hanko: draft.hanko.clone(),
        hash: draft.hash,
        proof_body_hash: draft.proof_body_hash,
        nonce: draft.nonce,
        proposer_is_left: draft.proposer_is_left,
    }
}

fn outgoing_account_input(
    account: &AccountConsensus,
    frame: AccountFrame,
    state_hash: [u8; 32],
    hanko: Vec<u8>,
    dispute: Option<&xln_rscore_engine::DisputeDraft>,
    bundled_ack: Option<&xln_rscore_engine::OutboundAck>,
) -> AccountInput {
    let envelope = outgoing_envelope(account);
    let frame = IncomingFrame {
        frame,
        state_hash,
        frame_hanko: Some(hanko),
        dispute: dispute.map(dispute_input),
        opening_refusal: None,
    };
    let kind = match bundled_ack {
        Some(ack) => AccountInputKind::AckFrame {
            ack: Some(IncomingAck {
                height: ack.height,
                frame_hash: ack.frame_hash,
                frame_hanko: Some(ack.frame_hanko.clone()),
                dispute: ack.dispute.as_ref().map(dispute_input),
            }),
            frame: Box::new(frame),
        },
        None => AccountInputKind::AckFrame {
            ack: None,
            frame: Box::new(frame),
        },
    };
    AccountInput { envelope, kind }
}

pub(crate) fn outbound_ack_input(account: &AccountConsensus) -> Option<AccountInput> {
    account.outbound_ack().map(|ack| AccountInput {
        envelope: outgoing_envelope(account),
        kind: AccountInputKind::Ack(IncomingAck {
            height: ack.height,
            frame_hash: ack.frame_hash,
            frame_hanko: Some(ack.frame_hanko.clone()),
            dispute: ack.dispute.as_ref().map(dispute_input),
        }),
    })
}

/// The exact proposal this Account already signed and sent, rebuilt from the
/// retained pending frame it still owns, or else its ACK of the current frame.
///
/// Parity target: `retainedAccountRecoveryInput` of the TypeScript
/// `proposeAccountsNow` handler clones them out of committed Account state. The
/// coordinator carries only the obligation, so the authoritative bytes are
/// rebuilt here, on the worker that owns the Account, and never from a stale
/// Entity-side mirror. Nothing is mutated: a resend is a pure read.
pub(crate) fn retained_recovery_input(account: &AccountConsensus) -> Option<AccountInput> {
    let pending = account.open_proposal().map(|pending| {
        outgoing_account_input(
            account,
            pending.frame.clone(),
            pending.state_hash,
            pending.hanko.clone(),
            pending.proposal_dispute(),
            pending.bundled_ack(),
        )
    });
    let current = account.current_height();
    let ack = account.outbound_ack().filter(|ack| ack.height == current);
    pending.or_else(|| ack.and_then(|_| outbound_ack_input(account)))
}

/// What the Account sends when it has no new frame. After a reconnect our unanswered proposal goes
/// out again, and the peer repeats its last frame because our ACK was lost. Our proposal carries
/// that ACK: the bare ACK must not take its place, or the peer never sees the proposal.
/// Parity: TS `alreadyCarriesAck`.
pub(crate) fn owed_response(
    account_id: AccountId,
    account: &AccountConsensus,
    owed: AccountResponseObligation,
) -> Result<Option<AccountInput>, BatchError> {
    let retained = owed
        .resend_pending_proposal
        .then(|| retained_recovery_input(account))
        .flatten();
    if !owed.ack {
        return Ok(retained);
    }
    let current = account.current_height();
    let carries_ack = |input: &AccountInput| matches!(&input.kind, AccountInputKind::AckFrame { ack: Some(ack), .. } if ack.height == current);
    retained
        .filter(carries_ack)
        .or_else(|| outbound_ack_input(account))
        .map(Some)
        .ok_or_else(|| BatchError::AccountsTree {
            account_id,
            detail: "ACCOUNT_FORCE_ACK_STATE_MISSING".to_string(),
        })
}

/// Parity target: the result of `applyCommittedAccountInput`
/// (core/entity/tx/handlers/account/committed-input.ts).
pub(crate) fn response_directive(
    account: &AccountConsensus,
    pure_ack: bool,
    verdict: &AccountInputVerdict,
) -> Option<AccountResponseObligation> {
    match verdict {
        AccountInputVerdict::FrameCommitted { .. } | AccountInputVerdict::FrameDuplicate { .. } => {
            Some(AccountResponseObligation::ACK)
        }
        // LEFT ignored our own frame while its frame was pending. It must see ours
        // again after the refusal, else neither side ever answers it. Without one
        // nothing is owed: a peer that proposes H+1 holds our ACK for H.
        AccountInputVerdict::FrameRefused { .. } if account.pending().is_some() => {
            Some(AccountResponseObligation::RESEND)
        }
        AccountInputVerdict::FrameRefused { .. }
        | AccountInputVerdict::DisputeApplied {
            pending_frame_withdrawn: true,
            ..
        } => Some(AccountResponseObligation::NONE),
        AccountInputVerdict::AckCommitted { .. } if pure_ack => {
            Some(AccountResponseObligation::NONE)
        }
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            response_directive(account, false, frame).or_else(|| {
                matches!(
                    **ack,
                    AccountInputVerdict::AckCommitted { .. }
                        | AccountInputVerdict::DisputeApplied {
                            pending_frame_withdrawn: true,
                            ..
                        }
                )
                .then_some(AccountResponseObligation::NONE)
            })
        }
        _ => None,
    }
}

pub(crate) fn proposal_row(
    account_id: AccountId,
    outcome: ProposalOutcome,
    account: &AccountConsensus,
) -> Result<ProposalRow, BatchError> {
    Ok(match outcome {
        ProposalOutcome::Idle { dropped } => ProposalRow {
            account_id,
            outbound_input: None,
            proposed: None,
            failed_htlc_locks: failed_htlc_locks(&dropped),
            failed_direct_payments: failed_direct_payments(&dropped),
            refused_lending_draws: refused_lending_draws(&dropped, account),
            ended_openings: ended_openings(&dropped),
            dropped: dropped_rows(account_id, &dropped)?,
        },
        ProposalOutcome::Proposed(proposed) => {
            let proposed = *proposed;
            let failed_htlc_locks = failed_htlc_locks(&proposed.dropped);
            let failed_direct_payments = failed_direct_payments(&proposed.dropped);
            let refused_lending_draws = refused_lending_draws(&proposed.dropped, account);
            let ended_openings = ended_openings(&proposed.dropped);
            let dropped = dropped_rows(account_id, &proposed.dropped)?;
            let frame_height = proposed.frame.height;
            let outbound_input = Some(outgoing_account_input(
                account,
                proposed.frame,
                proposed.state_hash,
                proposed.hanko.clone(),
                proposed.dispute.as_ref(),
                proposed.bundled_ack.as_ref(),
            ));
            let proposed = ProposedRow {
                frame_height,
                state_hash: proposed.state_hash,
                signature: proposed.signature,
                hanko: proposed.hanko,
                dispute_signature: proposed.dispute_signature,
                dispute_hanko: proposed.dispute_hanko,
                dispute: proposed.dispute,
                events: proposed.events,
                outputs_by_tx: proposed.outputs_by_tx,
                bundled_ack: proposed.bundled_ack,
            };
            ProposalRow {
                account_id,
                outbound_input,
                proposed: Some(proposed),
                dropped,
                failed_htlc_locks,
                failed_direct_payments,
                refused_lending_draws,
                ended_openings,
            }
        }
    })
}

pub(crate) fn apply_one_after_precheck(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    input: AccountInput,
    security: IncomingFrameSecurityContext<'_>,
    swap_market: &std::sync::Arc<xln_rscore_engine::SwapMarketPolicy>,
) -> (AccountInputVerdict, bool) {
    let clock = security.clock;
    let peer_authority = security.peer_certified_board_authority;
    let local_authority = security.local_certified_board_authority;
    let verdict = match input.kind {
        AccountInputKind::Ack(ack) => {
            match apply_incoming_ack_with_authority(
                account,
                &input.envelope,
                clock,
                ack,
                peer_authority,
                security.owning_entity_is_hub,
            ) {
                Ok(outcome) => ack_verdict(outcome),
                Err(error) => AccountInputVerdict::Failed(error.to_string()),
            }
        }
        AccountInputKind::AckFrame { ack, frame } => match ack {
            Some(ack) => match apply_incoming_ack_frame_with_authority(
                account,
                identity,
                &input.envelope,
                ack,
                *frame,
                swap_market,
                IncomingFrameSecurityContext {
                    clock,
                    owning_entity_is_hub: security.owning_entity_is_hub,
                    peer_certified_board_authority: peer_authority,
                    local_certified_board_authority: local_authority,
                    refusal_reason: security.refusal_reason,
                },
            ) {
                Ok(outcome) => ack_frame_verdict(account, outcome),
                Err(error) => AccountInputVerdict::Failed(error.to_string()),
            },
            None => match apply_incoming_frame_after_precheck(
                account,
                identity,
                &input.envelope,
                *frame,
                swap_market,
                IncomingFrameSecurityContext {
                    clock,
                    owning_entity_is_hub: security.owning_entity_is_hub,
                    peer_certified_board_authority: peer_authority,
                    local_certified_board_authority: local_authority,
                    refusal_reason: security.refusal_reason,
                },
            ) {
                Ok(outcome) => incoming_verdict(account, outcome),
                Err(error) => AccountInputVerdict::Failed(error.to_string()),
            },
        },
        AccountInputKind::Dispute(dispute) => {
            match apply_standalone_dispute(account, &input.envelope, clock, dispute, peer_authority)
            {
                Ok(outcome) => standalone_dispute_verdict(outcome),
                Err(error) => AccountInputVerdict::Failed(error.to_string()),
            }
        }
        AccountInputKind::BoardHankoRefresh(refresh) => {
            match apply_board_hanko_refresh(
                account,
                &input.envelope,
                clock,
                refresh,
                peer_authority,
            ) {
                Ok(outcome) => board_hanko_refresh_verdict(outcome),
                Err(error) => AccountInputVerdict::Failed(error.to_string()),
            }
        }
    };
    let changed = verdict_changes_account(&verdict);
    (verdict, changed)
}

/// Return only outcomes which are guaranteed not to mutate Account state.
///
/// The resident path uses this against its borrowed head before allocating a
/// mutable candidate. `apply_one` calls the same classifier, so the fast path
/// cannot drift into an alternate replay/rejection formula.
pub(crate) fn apply_one_without_mutation(
    account_id: AccountId,
    account: &AccountConsensus,
    identity: &SigningIdentity,
    input: &AccountInput,
    security: IncomingFrameSecurityContext<'_>,
) -> Option<AccountInputVerdict> {
    if account_id.as_bytes() != &input.envelope.from_entity_id {
        return Some(AccountInputVerdict::Failed(
            "ACCOUNT_INPUT_ACCOUNT_ID_MISMATCH".to_string(),
        ));
    }
    if !account.accepts_external_input() {
        // TypeScript drops frozen AccountInput before ACK/replay or board
        // verification can mutate the Account. J finality remains available
        // through the separate Entity-owned envelope-update path.
        return Some(frozen_input_verdict(account, input));
    }
    if let Some(authority) = security.peer_certified_board_authority
        && let Err(error) = authority.assert_entity(&input.envelope.from_entity_id)
    {
        return Some(AccountInputVerdict::Failed(error.to_string()));
    }
    let AccountInputKind::AckFrame { ack: None, frame } = &input.kind else {
        return None;
    };
    match classify_incoming_frame_without_mutation(
        account,
        identity,
        &input.envelope,
        frame,
        security,
    ) {
        Ok(Some(outcome)) => Some(incoming_verdict(account, outcome)),
        Ok(None) => None,
        Err(error) => Some(AccountInputVerdict::Failed(error.to_string())),
    }
}

/// Parity target: `rejectFrozenAccountInput`
/// (core/entity/tx/handlers/account/frozen-input.ts).
pub(crate) fn frozen_input_verdict(
    account: &AccountConsensus,
    input: &AccountInput,
) -> AccountInputVerdict {
    let (ack_height, frame) = match &input.kind {
        AccountInputKind::Ack(ack) => (Some(ack.height), None),
        AccountInputKind::AckFrame { ack, frame } => {
            (ack.as_ref().map(|ack| ack.height), Some(&frame.frame))
        }
        AccountInputKind::Dispute(_) | AccountInputKind::BoardHankoRefresh(_) => (None, None),
    };
    let refresh_height = match &input.kind {
        AccountInputKind::BoardHankoRefresh(refresh) => Some(refresh.height),
        _ => None,
    };
    let height = ack_height
        .or(frame.map(|frame| frame.height))
        .or(refresh_height)
        .map_or_else(|| "n/a".to_string(), |height| height.to_string());
    let peer = xln_rscore_protocol::hex_util::encode_hex_prefixed(&input.envelope.from_entity_id);
    let event = |txs: &[AccountTx]| {
        let names = txs.iter().map(AccountTx::wire_name).collect::<Vec<_>>();
        format!(
            "🛑 Frozen account input dropped for {} (height={height}, txs=[{}], ack={})",
            &peer[peer.len() - 4..],
            names.join(","),
            ack_height.is_some()
        )
    };
    let arriving = frame.map_or(&[][..], |frame| &frame.txs);
    let acked = account
        .pending()
        .filter(|_| ack_height.is_some() && arriving.is_empty());
    AccountInputVerdict::FrozenDropped {
        event: event(acked.map_or(arriving, |pending| &pending.frame.txs)),
        event_after_start: acked.map(|_| event(arriving)),
    }
}

fn standalone_dispute_verdict(outcome: StandaloneInputOutcome) -> AccountInputVerdict {
    match outcome {
        StandaloneInputOutcome::Applied { events } => AccountInputVerdict::DisputeApplied {
            events,
            pending_frame_withdrawn: false,
            failed_direct_payments: Vec::new(),
            failed_htlc_locks: Vec::new(),
            ended_openings: Vec::new(),
        },
        StandaloneInputOutcome::Withdrawn {
            events,
            evicted_txs,
        } => {
            let reason = "ACCOUNT_CREDIT_POLICY_PEER_REFUSED".to_string();
            let mut failed_direct_payments = Vec::new();
            let mut failed_htlc_locks = Vec::new();
            let ended_openings = evicted_txs
                .iter()
                .filter(|tx| matches!(tx, AccountTx::CrossPullLock { .. }))
                .filter_map(|tx| Some((tx.cross_j_order_id()?.into(), OpeningRefusal::Refused)))
                .collect();
            for tx in evicted_txs {
                match tx {
                    AccountTx::DirectPayment { .. } => {
                        let reason = if tx.is_trusted_payer_leg() {
                            "TRUSTED_PAYMENT_HUB_REFUSED".to_string()
                        } else {
                            reason.clone()
                        };
                        failed_direct_payments.push((tx, reason));
                    }
                    AccountTx::HtlcLock(lock) => failed_htlc_locks.push(FailedHtlcLockRow {
                        hashlock: *lock.hashlock.bytes(),
                        lock_id: lock.lock_id,
                        reason: reason.clone(),
                        upstream_resolution: None,
                    }),
                    _ => {}
                }
            }
            AccountInputVerdict::DisputeApplied {
                events,
                pending_frame_withdrawn: true,
                failed_direct_payments,
                failed_htlc_locks,
                ended_openings,
            }
        }
        StandaloneInputOutcome::Rejected { reason } => {
            AccountInputVerdict::DisputeRejected { reason }
        }
    }
}

fn board_hanko_refresh_verdict(outcome: StandaloneInputOutcome) -> AccountInputVerdict {
    match outcome {
        StandaloneInputOutcome::Applied { events } => {
            AccountInputVerdict::BoardHankoRefreshApplied { events }
        }
        StandaloneInputOutcome::Withdrawn { events, .. } => {
            AccountInputVerdict::BoardHankoRefreshApplied { events }
        }
        StandaloneInputOutcome::Rejected { reason } => {
            AccountInputVerdict::BoardHankoRefreshRejected { reason }
        }
    }
}

fn incoming_verdict(account: &AccountConsensus, outcome: IncomingOutcome) -> AccountInputVerdict {
    match outcome {
        IncomingOutcome::Committed {
            height,
            state_hash,
            ack_signature,
            ack_hanko,
            ack_dispute_signature,
            ack_dispute_hanko,
            events,
            rolled_back,
            committed_frame,
            ack_dispute,
        } => AccountInputVerdict::FrameCommitted {
            height,
            state_hash,
            ack_signature,
            ack_hanko,
            ack_dispute_signature: ack_dispute_signature.map(|signature| *signature),
            ack_dispute_hanko,
            events,
            rolled_back,
            committed_frame,
            ack_dispute: ack_dispute.map(|draft| *draft),
        },
        IncomingOutcome::CollisionIgnored { height, queued } => {
            AccountInputVerdict::FrameCollisionIgnored { height, queued }
        }
        IncomingOutcome::Duplicate {
            height,
            state_hash,
            ack_hanko,
            ack_dispute,
        } => AccountInputVerdict::FrameDuplicate {
            height,
            state_hash,
            ack_hanko,
            ack_dispute: ack_dispute.map(|draft| *draft),
        },
        IncomingOutcome::Stale {
            height,
            current_height,
        } => AccountInputVerdict::FrameStale {
            height,
            current_height,
        },
        IncomingOutcome::DisputeRequired {
            reason,
            evidence_secrets,
            signed_frame,
        } => AccountInputVerdict::FrameDisputeRequired {
            reason,
            evidence_secrets,
            signed_frame: *signed_frame,
        },
        IncomingOutcome::Refused {
            events,
            proof,
            signature,
            head,
            ended_openings,
        } => AccountInputVerdict::FrameRefused {
            events,
            signature,
            head,
            ended_openings,
            input: Box::new(AccountInput {
                envelope: outgoing_envelope(account),
                kind: AccountInputKind::Dispute(proof.as_ref().clone()),
            }),
            proof,
        },
        IncomingOutcome::Rejected { reason } => AccountInputVerdict::FrameRejected { reason },
    }
}

fn ack_verdict(outcome: AckOutcome) -> AccountInputVerdict {
    match outcome {
        AckOutcome::Committed {
            height,
            state_hash,
            events,
            committed_frame,
        } => AccountInputVerdict::AckCommitted {
            height,
            state_hash,
            events,
            committed_frame,
        },
        AckOutcome::Accepted { height } => AccountInputVerdict::AckAccepted { height },
        AckOutcome::Withdrawn {
            events,
            evicted_txs,
        } => standalone_dispute_verdict(StandaloneInputOutcome::Withdrawn {
            events,
            evicted_txs,
        }),
        AckOutcome::Stale {
            height,
            current_height,
        } => AccountInputVerdict::AckStale {
            height,
            current_height,
        },
        AckOutcome::Rejected { reason } => AccountInputVerdict::AckRejected { reason },
    }
}

fn ack_frame_verdict(account: &AccountConsensus, outcome: AckFrameOutcome) -> AccountInputVerdict {
    match outcome {
        AckFrameOutcome::Replay { frame } => incoming_verdict(account, *frame),
        AckFrameOutcome::Applied { ack, frame } => AccountInputVerdict::AckFrameApplied {
            ack: Box::new(ack_verdict(*ack)),
            frame: Box::new(incoming_verdict(account, *frame)),
        },
        AckFrameOutcome::Rejected { phase, reason } => {
            AccountInputVerdict::AckFrameRejected { phase, reason }
        }
    }
}

fn verdict_changes_account(verdict: &AccountInputVerdict) -> bool {
    match verdict {
        AccountInputVerdict::FrameCommitted { .. }
        | AccountInputVerdict::FrameRefused { .. }
        | AccountInputVerdict::AckCommitted { .. }
        | AccountInputVerdict::DisputeApplied { .. }
        | AccountInputVerdict::BoardHankoRefreshApplied { .. } => true,
        AccountInputVerdict::AckFrameApplied { ack, frame } => {
            verdict_changes_account(ack) || verdict_changes_account(frame)
        }
        AccountInputVerdict::FrameCollisionIgnored { .. }
        | AccountInputVerdict::FrameDuplicate { .. }
        | AccountInputVerdict::FrameStale { .. }
        | AccountInputVerdict::FrameDisputeRequired { .. }
        | AccountInputVerdict::FrameRejected { .. }
        | AccountInputVerdict::AckAccepted { .. }
        | AccountInputVerdict::AckStale { .. }
        | AccountInputVerdict::AckRejected { .. }
        | AccountInputVerdict::AckFrameRejected { .. }
        | AccountInputVerdict::DisputeRejected { .. }
        | AccountInputVerdict::BoardHankoRefreshRejected { .. }
        | AccountInputVerdict::FrozenDropped { .. }
        | AccountInputVerdict::Failed(_) => false,
    }
}

pub(crate) fn verdict_commits_genesis(verdict: &AccountInputVerdict) -> bool {
    match verdict {
        AccountInputVerdict::FrameCommitted { height: 1, .. } => true,
        AccountInputVerdict::AckFrameApplied { frame, .. } => verdict_commits_genesis(frame),
        AccountInputVerdict::FrameCommitted { .. }
        | AccountInputVerdict::FrameCollisionIgnored { .. }
        | AccountInputVerdict::FrameDuplicate { .. }
        | AccountInputVerdict::FrameStale { .. }
        | AccountInputVerdict::FrameDisputeRequired { .. }
        | AccountInputVerdict::FrameRefused { .. }
        | AccountInputVerdict::FrameRejected { .. }
        | AccountInputVerdict::AckCommitted { .. }
        | AccountInputVerdict::AckAccepted { .. }
        | AccountInputVerdict::AckStale { .. }
        | AccountInputVerdict::AckRejected { .. }
        | AccountInputVerdict::AckFrameRejected { .. }
        | AccountInputVerdict::DisputeApplied { .. }
        | AccountInputVerdict::DisputeRejected { .. }
        | AccountInputVerdict::BoardHankoRefreshApplied { .. }
        | AccountInputVerdict::BoardHankoRefreshRejected { .. }
        | AccountInputVerdict::FrozenDropped { .. }
        | AccountInputVerdict::Failed(_) => false,
    }
}

/// Accept only the pre-input Account genesis that the Entity itself creates.
///
/// Comparing against a Rust-constructed empty state is intentionally stronger
/// than a hand-maintained list of "must be empty" sections. When AccountState
/// gains another committed financial section, its root changes and Create is
/// fail-closed until that section is canonically empty too.
pub(crate) fn validate_genesis_seed(
    owner_entity_id: [u8; 32],
    seed: &AccountSeed,
) -> Result<AccountConsensus, BatchError> {
    let account_id = seed.account_id;
    if seed.replica.owner().as_bytes() != &owner_entity_id {
        return Err(BatchError::WaveAccountOwner {
            account_id,
            entity_id: hex_of(&owner_entity_id),
        });
    }
    if seed.replica.counterparty().as_bytes() != account_id.as_bytes() {
        return Err(BatchError::WaveCreateCounterparty {
            account_id,
            counterparty: hex_of(seed.replica.counterparty().as_bytes()),
        });
    }
    if seed.consensus.is_some() {
        return Err(BatchError::WaveCreateConsensus(account_id));
    }
    let mempool_len = seed.replica.envelope().mempool_len();
    if mempool_len != 0 {
        return Err(BatchError::WaveCreateMempool {
            account_id,
            actual: mempool_len,
        });
    }
    let clause_evaluator = seed
        .replica
        .clause_evaluator()
        .copied()
        .ok_or(BatchError::WaveCreateTransformer(account_id))?;

    let state = seed.replica.state();
    let expected_state =
        AccountState::new(state.identity().clone(), state.dispute_config(), Vec::new())
            .map_err(|error| state_error(account_id, &error))?;
    let expected = expected_state
        .payment_profile_account_state_root()
        .map_err(|error| state_error(account_id, &error))?;
    let actual = state
        .payment_profile_account_state_root()
        .map_err(|error| state_error(account_id, &error))?;
    if actual != expected {
        return Err(BatchError::WaveCreateNonGenesis {
            account_id,
            actual: hex_of(&actual),
            expected: hex_of(&expected),
        });
    }

    // The seed proves the Entity built the one canonical H=0 shell; it is not
    // a replica snapshot we trust. Rebuild the financial state and envelope
    // from Rust-owned constants so an unmodelled seed field can never become
    // authoritative merely because it happened to hash into the imported
    // leaf. Only status/public pin and the two validated empty collection
    // commitments survive as carried fields; consensus derives every H=0
    // height/frame/proof field itself.
    let envelope = validate_genesis_envelope(account_id, &seed.replica)?;
    let mut replica = AccountReplica::new(seed.replica.owner().clone(), expected_state)
        .map_err(|error| state_error(account_id, &error))?;
    replica.set_clause_evaluator(clause_evaluator);
    replica.set_envelope(envelope);
    Ok(AccountConsensus::new(replica))
}

fn validate_genesis_envelope(
    account_id: AccountId,
    replica: &AccountReplica,
) -> Result<AccountEnvelope, BatchError> {
    let fields = replica.envelope().fields();
    let mut actual: BTreeMap<&str, &CanonicalValue> = BTreeMap::new();
    for (name, value) in fields {
        if actual.insert(name.as_str(), value).is_some() {
            return Err(create_envelope_error(
                account_id,
                format!("DUPLICATE_FIELD:{name}"),
            ));
        }
    }
    let public_pinned = match actual.get("publicPinned") {
        None => false,
        Some(CanonicalValue::Bool(true)) => true,
        Some(_) => {
            return Err(create_envelope_error(
                account_id,
                "PUBLIC_PINNED_NON_CANONICAL".to_string(),
            ));
        }
    };
    let policy_root = validate_genesis_shadow(account_id, actual.get("shadow").copied())?;
    let expected = genesis_envelope_fields(replica, public_pinned, &policy_root);
    if actual.len() != expected.len() {
        let expected_names: BTreeSet<&str> =
            expected.iter().map(|(name, _)| name.as_str()).collect();
        if let Some(extra) = actual.keys().find(|name| !expected_names.contains(**name)) {
            return Err(create_envelope_error(
                account_id,
                format!("EXTRA_FIELD:{extra}"),
            ));
        }
        if let Some(missing) = expected
            .iter()
            .map(|(name, _)| name.as_str())
            .find(|name| !actual.contains_key(name))
        {
            return Err(create_envelope_error(
                account_id,
                format!("MISSING_FIELD:{missing}"),
            ));
        }
        return Err(create_envelope_error(account_id, "FIELD_COUNT".to_string()));
    }
    for (name, expected_value) in &expected {
        let Some(actual_value) = actual.get(name.as_str()) else {
            return Err(create_envelope_error(
                account_id,
                format!("MISSING_FIELD:{name}"),
            ));
        };
        if !canonical_exact_eq(actual_value, expected_value) {
            return Err(create_envelope_error(
                account_id,
                format!("FIELD_NON_CANONICAL:{name}"),
            ));
        }
    }

    let carried = expected
        .into_iter()
        .filter(|(name, _)| {
            matches!(
                name.as_str(),
                "status" | "publicPinned" | "pendingWithdrawals" | "shadow"
            )
        })
        .collect();
    AccountEnvelope::new_with_rebalance_shadow_rows(
        carried,
        Vec::new(),
        replica.envelope().rebalance_shadow_policy_rows(),
        Vec::new(),
    )
    .map_err(|error| create_envelope_error(account_id, error.to_string()))
}

/// Build the one canonical locally-opened H=0 Account shell. Entity code
/// supplies intent; the Account layer owns every shell byte and validates the
/// result through the same Create gate used by resident workers.
#[derive(Clone, Debug)]
pub struct LocalGenesisSeedParams {
    pub owner_entity_id: [u8; 32],
    pub account_id: AccountId,
    pub domain: AccountDomain,
    pub watch_seed: xln_rscore_engine::WatchSeed,
    pub dispute_config: xln_rscore_engine::AccountDisputeConfig,
    pub clause_evaluator: [u8; 20],
    pub public_pinned: bool,
    pub policy_rows: Vec<(u32, CanonicalValue)>,
}

pub fn build_local_genesis_seed(params: LocalGenesisSeedParams) -> Result<AccountSeed, BatchError> {
    let LocalGenesisSeedParams {
        owner_entity_id,
        account_id,
        domain,
        watch_seed,
        dispute_config,
        clause_evaluator,
        public_pinned,
        policy_rows,
    } = params;
    let owner =
        parse_entity_id(owner_entity_id).map_err(|error| state_error(account_id, &error))?;
    let peer =
        parse_entity_id(*account_id.as_bytes()).map_err(|error| state_error(account_id, &error))?;
    if owner == peer {
        return Err(BatchError::WaveCreateCounterparty {
            account_id,
            counterparty: hex_of(account_id.as_bytes()),
        });
    }
    let (left, right) = if owner < peer {
        (owner.clone(), peer)
    } else {
        (peer, owner.clone())
    };
    let identity = AccountIdentity::new(domain, left, right, watch_seed)
        .map_err(|error| state_error(account_id, &error))?;
    let state = AccountState::new(identity, dispute_config, Vec::new())
        .map_err(|error| state_error(account_id, &error))?;
    let mut replica =
        AccountReplica::new(owner, state).map_err(|error| state_error(account_id, &error))?;
    replica.set_clause_evaluator(clause_evaluator);
    let empty_root = format!("0x{}", hex_of(&[0_u8; 32]));
    let fields = genesis_envelope_fields(&replica, public_pinned, &empty_root);
    let envelope = AccountEnvelope::new(fields, Vec::new())
        .map_err(|error| create_envelope_error(account_id, error.to_string()))?;
    replica.set_envelope(envelope);
    for (token_id, policy) in policy_rows {
        let token = xln_rscore_engine::TokenId::new(token_id)
            .map_err(|error| state_error(account_id, &error))?;
        replica
            .set_rebalance_shadow_policy(token, policy)
            .map_err(|error| state_error(account_id, &error))?;
    }
    let seed = AccountSeed {
        account_id,
        replica,
        consensus: None,
    };
    // Validate the creation shell, then retain it until worker admission.
    // AccountConsensus takes ownership of height/proof fields; returning its
    // stripped replica here would make the next seed validation incomplete.
    validate_genesis_seed(owner_entity_id, &seed)?;
    Ok(seed)
}

fn genesis_envelope_fields(
    replica: &AccountReplica,
    public_pinned: bool,
    policy_root: &str,
) -> Vec<(String, CanonicalValue)> {
    let zero_root = CanonicalValue::String(format!("0x{}", hex_of(&[0_u8; 32])));
    let mut fields = vec![(
        "status".to_string(),
        CanonicalValue::String("active".to_string()),
    )];
    if public_pinned {
        fields.push(("publicPinned".to_string(), CanonicalValue::Bool(true)));
    }
    fields.extend([
        (
            "currentHeight".to_string(),
            CanonicalValue::Number(CanonicalNumber::from_u32(0)),
        ),
        (
            "rollbackCount".to_string(),
            CanonicalValue::Number(CanonicalNumber::from_u32(0)),
        ),
        (
            "proofHeader".to_string(),
            CanonicalValue::Object(vec![
                (
                    "fromEntity".to_string(),
                    CanonicalValue::String(replica.owner().to_string()),
                ),
                (
                    "toEntity".to_string(),
                    CanonicalValue::String(replica.counterparty().to_string()),
                ),
                (
                    "nextProofNonce".to_string(),
                    CanonicalValue::Number(CanonicalNumber::from_u32(1)),
                ),
            ]),
        ),
        (
            "currentFrameHash".to_string(),
            CanonicalValue::String(String::new()),
        ),
        ("pendingWithdrawals".to_string(), zero_root.clone()),
        (
            "shadow".to_string(),
            CanonicalValue::Object(vec![(
                "rebalance".to_string(),
                CanonicalValue::Object(vec![
                    (
                        "policyRoot".to_string(),
                        CanonicalValue::String(policy_root.to_string()),
                    ),
                    ("submittedAtByTokenRoot".to_string(), zero_root),
                ]),
            )]),
        ),
    ]);
    fields
}

/// The rebalance routing policy is Entity-owned rather than an Account
/// financial transition, so Create carries its already-computed Patricia
/// root. The protocol fingerprint binds this exact two-root projection; this
/// validator admits no quote/request/evidence bodies and requires the
/// submitted-at tree to still be empty at H=0. A later typed CreateSpec can
/// carry the policy rows and let Rust recompute this root, without widening
/// today's seed surface.
fn validate_genesis_shadow(
    account_id: AccountId,
    shadow: Option<&CanonicalValue>,
) -> Result<String, BatchError> {
    let Some(CanonicalValue::Object(shadow)) = shadow else {
        return Err(create_envelope_error(
            account_id,
            "FIELD_NON_CANONICAL:shadow".to_string(),
        ));
    };
    let [(rebalance_name, CanonicalValue::Object(rebalance))] = shadow.as_slice() else {
        return Err(create_envelope_error(
            account_id,
            "FIELD_NON_CANONICAL:shadow".to_string(),
        ));
    };
    if rebalance_name != "rebalance" {
        return Err(create_envelope_error(
            account_id,
            "FIELD_NON_CANONICAL:shadow".to_string(),
        ));
    }
    let [
        (policy_name, CanonicalValue::String(policy_root)),
        (submitted_name, submitted_root),
    ] = rebalance.as_slice()
    else {
        return Err(create_envelope_error(
            account_id,
            "FIELD_NON_CANONICAL:shadow.rebalance".to_string(),
        ));
    };
    if policy_name != "policyRoot"
        || !is_canonical_root_text(policy_root)
        || submitted_name != "submittedAtByTokenRoot"
        || !canonical_exact_eq(
            submitted_root,
            &CanonicalValue::String(format!("0x{}", hex_of(&[0_u8; 32]))),
        )
    {
        return Err(create_envelope_error(
            account_id,
            "FIELD_NON_CANONICAL:shadow.rebalance".to_string(),
        ));
    }
    Ok(policy_root.clone())
}

fn is_canonical_root_text(value: &str) -> bool {
    value.len() == 66
        && value.starts_with("0x")
        && value
            .as_bytes()
            .iter()
            .skip(2)
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
}

fn canonical_exact_eq(actual: &CanonicalValue, expected: &CanonicalValue) -> bool {
    match (actual, expected) {
        (CanonicalValue::Null, CanonicalValue::Null) => true,
        (CanonicalValue::Bool(left), CanonicalValue::Bool(right)) => left == right,
        (CanonicalValue::Number(left), CanonicalValue::Number(right)) => left == right,
        (CanonicalValue::BigInt(left), CanonicalValue::BigInt(right)) => left == right,
        (CanonicalValue::String(left), CanonicalValue::String(right)) => left == right,
        (CanonicalValue::Array(left), CanonicalValue::Array(right))
        | (CanonicalValue::Set(left), CanonicalValue::Set(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| canonical_exact_eq(left, right))
        }
        (CanonicalValue::Map(left), CanonicalValue::Map(right)) => {
            left.len() == right.len()
                && left.iter().zip(right).all(
                    |((left_key, left_value), (right_key, right_value))| {
                        canonical_exact_eq(left_key, right_key)
                            && canonical_exact_eq(left_value, right_value)
                    },
                )
        }
        (CanonicalValue::Object(left), CanonicalValue::Object(right)) => {
            left.len() == right.len()
                && left.iter().zip(right).all(
                    |((left_name, left_value), (right_name, right_value))| {
                        left_name == right_name && canonical_exact_eq(left_value, right_value)
                    },
                )
        }
        _ => false,
    }
}

fn create_envelope_error(account_id: AccountId, detail: String) -> BatchError {
    BatchError::WaveCreateEnvelope { account_id, detail }
}

pub(crate) fn active(account: &AccountConsensus) -> Result<bool, BatchError> {
    Ok(
        match account
            .replica()
            .envelope()
            .fields()
            .iter()
            .find(|(name, _)| name == "status")
            .map(|(_, value)| value)
        {
            None => true,
            Some(CanonicalValue::String(value)) => value == "active",
            Some(_) => false,
        },
    )
}

/// Parity twin of `is_signed`
/// (rscore/crates/engine/src/tx/handlers/settlement.rs:1685), which itself
/// mirrors `getSignedSettlementWorkspaceTxError`
/// (core/account/tx/handlers/settlement/transition.ts:636-648). The engine
/// item is `pub(crate)`, so the Entity-side eligibility read reproduces the
/// exact marker set and truthiness instead of importing it. Empty strings and
/// `null` are absent, exactly like the TypeScript `!value` checks.
fn settlement_workspace_is_signed(workspace: &CanonicalValue) -> bool {
    let CanonicalValue::Object(fields) = workspace else {
        return false;
    };
    let field = |name: &str| {
        fields
            .iter()
            .find_map(|(key, value)| (key == name).then_some(value))
    };
    let marker = |name: &str| matches!(field(name), Some(CanonicalValue::String(value)) if !value.is_empty());
    marker("settlementHash")
        || marker("leftHanko")
        || marker("rightHanko")
        || field("postSettlementDisputeProof")
            .is_some_and(|proof| !matches!(proof, CanonicalValue::Null))
}

/// The exemption half of the same rule: once the workspace is signed only the
/// transitions that finish that settlement (`hanko`, `submit`) and J-event
/// claims may still touch the Account. Every other kind stays queued as retry
/// material until the Depository result is observed, so it is not proposable
/// work.
fn survives_signed_settlement_freeze(tx: &AccountTx) -> bool {
    match tx {
        AccountTx::JEventClaim(_) => true,
        AccountTx::SettleTransition { data } => matches!(
            data,
            CanonicalValue::Object(fields)
                if matches!(
                    fields
                        .iter()
                        .find_map(|(key, value)| (key == "kind").then_some(value)),
                    Some(CanonicalValue::String(kind)) if kind == "hanko" || kind == "submit"
                )
        ),
        _ => false,
    }
}

pub(crate) fn settlement_frozen(account: &AccountConsensus) -> bool {
    account
        .replica()
        .state()
        .settlement_workspace()
        .is_some_and(settlement_workspace_is_signed)
}

/// Parity target: `accountHasProposableMempoolForEntity`
/// (core/entity/consensus/account/mempool-eligibility.ts:14-32). A durable
/// mempool is not runnable work: at least one queued transaction must survive
/// both the HTLC slot cap and the signed-settlement freeze, or waking the
/// Entity for this Account only manufactures empty Entity heights.
///
/// The post-commit Hanko half of the TypeScript predicate
/// (`accountTxAwaitsPostCommitHanko`, mempool-eligibility.ts:24) is already
/// handled on the resident path: `materialize_deferred_settlement_approvals`
/// collects those Accounts into `deferred_accounts`, and
/// `entity_outbound_round` (rscore/crates/entity-kernel/src/resident.rs)
/// retains them out of `proposable_account_ids()` before the outbound stage,
/// while the certified witness is attached in the same Runtime frame by
/// `attach_certified_settlement_hankos`
/// (rscore/crates/runtime/src/machine/apply.rs). Repeating it here would be a
/// second copy of that lifecycle, not a parity fix.
pub(crate) fn proposable(account: &AccountConsensus) -> Result<bool, BatchError> {
    if account.pending().is_some() {
        return Ok(false);
    }
    if !active(account)? {
        return Ok(false);
    }
    Ok(account.mempool().iter().any(runnable(account)))
}

/// Whether a queued tx passes a full lock table and a signed settlement, and is not money that
/// waits for its payee.
pub(crate) fn runnable(account: &AccountConsensus) -> impl Fn(&AccountTx) -> bool + use<'_> {
    let locks_full = account.replica().state().htlc_slots_full();
    let frozen = settlement_frozen(account);
    move |tx| {
        (!locks_full || !matches!(tx, AccountTx::HtlcLock(_)))
            && (!frozen || survives_signed_settlement_freeze(tx))
            && !account.held_forward_waits(tx)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RebalanceWork {
    /// A submitted request waits for the chain, and a disputed Account keeps its request for ever:
    /// polling for either signs one empty Entity frame per second.
    Waiting,
    /// A periodic tick may still move it; the Entity kernel asks its own reserves and rates.
    Tick,
}

/// Exact Rust twin of `core/entity/account/account-work-flags.ts`.
///
/// This is deliberately derived from the resident Account replica rather than
/// accepted from Runtime or persisted as scheduler metadata. Candidate
/// promotion/rollback can therefore move the work index atomically with the
/// Account leaf that authorizes it.
pub(crate) fn rebalance_work(
    account: &AccountConsensus,
) -> Result<Option<RebalanceWork>, BatchError> {
    let zero = BigInt::from(0_u8);
    let replica = account.replica();
    let mut requested = replica
        .state()
        .requested_rebalance_entries()
        .map_err(|error| BatchError::FinancialView(error.to_string()))?;
    requested.retain(|(_, amount)| *amount > zero);
    let withdrawal = has_withdrawal_work(account)?;
    if requested.is_empty() && !withdrawal {
        return Ok(None);
    }
    let submitted = replica.envelope().rebalance_shadow_submitted_rows();
    let is_submitted = |token_id: u32| submitted.iter().any(|row| row.0 == token_id && row.1 > 0);
    let moves = withdrawal
        || requested
            .iter()
            .any(|(token_id, _)| !is_submitted(u32::from(token_id.get())));
    Ok(Some(if moves && active(account)? {
        RebalanceWork::Tick
    } else {
        RebalanceWork::Waiting
    }))
}

fn has_withdrawal_work(account: &AccountConsensus) -> Result<bool, BatchError> {
    let replica = account.replica();
    let state = replica.state();
    let zero = BigInt::from(0_u8);
    let has_settlement_transition = account
        .mempool()
        .iter()
        .chain(
            account
                .pending()
                .into_iter()
                .flat_map(|pending| pending.frame.txs.iter()),
        )
        .any(|tx| matches!(tx, AccountTx::SettleTransition { .. }));
    if account.pending().is_some() || has_settlement_transition {
        return Ok(false);
    }
    let owner_is_left = replica.owner_side() == Side::Left;
    if let Some(workspace) = state.settlement_workspace() {
        return settlement_workspace_has_rebalance_work(workspace, owner_is_left);
    }
    for delta in state.deltas() {
        let token_id = delta.token_id();
        if state
            .requested_rebalance(token_id)
            .is_some_and(|amount| amount > &zero)
        {
            continue;
        }
        let total = delta.ondelta() + delta.offdelta();
        let collateral = delta.collateral().max(&zero);
        let out_collateral = if owner_is_left {
            if total > zero {
                total.min(collateral.clone())
            } else {
                zero.clone()
            }
        } else if total > zero {
            (collateral - total).max(zero.clone())
        } else {
            collateral.clone()
        };
        let available = out_collateral - delta.hold(replica.owner_side());
        if available <= zero {
            continue;
        }
        // Leaf-only coarse index (TS `classifyAccountWork` `catalogSlotAnchor`):
        // no Entity config is in reach here. The wake question and the handler
        // decide by the Entity's committed `usdReferenceTokens`.
        let Some(anchor) = xln_rscore_protocol::catalog_token_anchor(u32::from(token_id.get()))
        else {
            continue;
        };
        let soft_limit = xln_rscore_protocol::whole_usd_to_anchored_amount(
            anchor,
            &BigInt::from(xln_rscore_protocol::DEFAULT_REBALANCE_POLICY_USD.0),
        )
        .map_err(|error| BatchError::FinancialView(error.to_string()))?;
        if available > soft_limit {
            return Ok(true);
        }
    }
    Ok(false)
}

fn settlement_workspace_has_rebalance_work(
    workspace: &CanonicalValue,
    owner_is_left: bool,
) -> Result<bool, BatchError> {
    let CanonicalValue::Object(fields) = workspace else {
        return Err(BatchError::FinancialView(
            "SETTLEMENT_WORKSPACE_OBJECT".into(),
        ));
    };
    let field = |name: &str| {
        fields
            .iter()
            .find_map(|(key, value)| (key == name).then_some(value))
    };
    let matches_owner = matches!(field("lastModifiedByLeft"), Some(CanonicalValue::Bool(value)) if *value == owner_is_left)
        && matches!(field("executorIsLeft"), Some(CanonicalValue::Bool(value)) if *value == owner_is_left);
    let hanko_name = if owner_is_left {
        "rightHanko"
    } else {
        "leftHanko"
    };
    let has_hanko =
        matches!(field(hanko_name), Some(CanonicalValue::String(value)) if !value.is_empty());
    let c2r_ops = matches!(field("ops"), Some(CanonicalValue::Array(ops)) if !ops.is_empty() && ops.iter().all(|op| {
        matches!(op, CanonicalValue::Object(fields) if fields.iter().any(|(name, value)| {
            name == "type" && value == &CanonicalValue::String("c2r".into())
        }))
    }));
    Ok(matches!(
        field("status"),
        Some(CanonicalValue::String(value)) if value == "ready_to_submit"
    ) && matches_owner
        && c2r_ops
        && has_hanko)
}

/// Rebuild one restored account using the same canonical path as the legacy
/// forest. Resident workers call this before taking ownership of the value;
/// keeping the constructor here prevents the two stores from drifting on
/// pending-frame replay or swap-market validation.
pub(crate) fn restore_seed_account(
    seed: AccountSeed,
    swap_market: &std::sync::Arc<xln_rscore_engine::SwapMarketPolicy>,
) -> Result<(AccountId, AccountConsensus, [u8; 32]), BatchError> {
    let account_id = seed.account_id;
    let account = match seed.consensus {
        None => AccountConsensus::new(seed.replica),
        Some(snapshot) => {
            AccountConsensus::restore_from_checkpoint(seed.replica, snapshot, swap_market).map_err(
                |error| BatchError::SeedRestore {
                    account_id,
                    detail: error.to_string(),
                },
            )?
        }
    };
    let leaf = leaf_root(account_id, &account)?;
    Ok((account_id, account, leaf))
}

pub(crate) struct RestoredCheckpointAccount {
    pub account_id: AccountId,
    pub account: AccountConsensus,
    pub leaf: [u8; 32],
    pub owner: [u8; 32],
    pub signer_id: String,
}

/// Reconstruct and authenticate one exact checkpoint row. Both resident and
/// legacy forests use this one path, so pending-frame replay, retained Hanko
/// validation, and the claimed leaf cannot drift between restore backends.
pub(crate) fn restore_checkpoint_account(
    row: AccountRestore,
    swap_market: &std::sync::Arc<xln_rscore_engine::SwapMarketPolicy>,
) -> Result<RestoredCheckpointAccount, BatchError> {
    let account_id = row.account_id;
    let owner = *row.replica.owner().as_bytes();
    if let Some(pending) = row.consensus.pending.as_ref() {
        xln_rscore_engine::verify_saved_hanko(&pending.hanko, &pending.state_hash, &owner)
            .map_err(|error| state_error(account_id, &error))?;
    }
    if let (Some(current), Some(counterparty_hanko)) = (
        row.consensus.current.as_ref(),
        row.consensus.counterparty_frame_hanko.as_ref(),
    ) {
        xln_rscore_engine::verify_saved_hanko(
            counterparty_hanko,
            &current.state_hash,
            row.replica.counterparty().as_bytes(),
        )
        .map_err(|error| state_error(account_id, &error))?;
    }
    if let (Some(current), Some(local_hanko)) = (
        row.consensus.current.as_ref(),
        row.consensus.local_committed_frame_hanko.as_ref(),
    ) {
        xln_rscore_engine::verify_saved_hanko(local_hanko, &current.state_hash, &owner)
            .map_err(|error| state_error(account_id, &error))?;
    }
    let claimed_leaf = row.account_leaf;
    let account = AccountConsensus::restore_from_certified_entity_checkpoint(
        row.replica,
        row.consensus,
        swap_market,
        claimed_leaf,
    )
    .map_err(|error| state_error(account_id, &error))?;
    let leaf = leaf_root(account_id, &account)?;
    if leaf != claimed_leaf {
        return Err(BatchError::CheckpointAccountLeaf {
            account_id,
            actual: hex_of(&leaf),
            expected: hex_of(&claimed_leaf),
        });
    }
    Ok(RestoredCheckpointAccount {
        account_id,
        account,
        leaf,
        owner,
        signer_id: row.signer_id,
    })
}

/// Why a stranger may not open an Account with this first input. Every field
/// checked here is the peer's choice, so the answer evicts its transaction.
///
/// The peer chooses the bilateral clock but we sign every proof carrying it.
/// Our own side is our counter-dispute share of T = S + left + right and our
/// Pull reveal window; a short one lets the peer finalize a stale proof before
/// we can counter. Parity target: `resolveInboundDisputeConfig`.
pub(crate) fn inbound_genesis_refusal(
    account_id: AccountId,
    owner_entity_id: [u8; 32],
    input: &AccountInput,
    policy: &crate::EntityAccountGenesisPolicy,
) -> Option<String> {
    let envelope = &input.envelope;
    if envelope.from_entity_id != *account_id.as_bytes()
        || envelope.to_entity_id != owner_entity_id
        || envelope.from_entity_id == envelope.to_entity_id
    {
        return Some("PARTIES".into());
    }
    if envelope.domain != policy.expected_domain {
        return Some("DOMAIN_POLICY".into());
    }
    if envelope.watch_seed.is_none() {
        return Some("WATCH_SEED_REQUIRED".into());
    }
    let own_seconds = if owner_entity_id < envelope.from_entity_id {
        envelope.dispute_config.left_response_seconds()
    } else {
        envelope.dispute_config.right_response_seconds()
    };
    if own_seconds < policy.min_own_response_seconds {
        return Some(format!(
            "DISPUTE_CONFIG_OWN_WINDOW_BELOW_FLOOR:{own_seconds}:{}",
            policy.min_own_response_seconds
        ));
    }
    match &input.kind {
        AccountInputKind::AckFrame { frame, .. } if frame.frame.height == 1 => None,
        AccountInputKind::AckFrame { .. } => Some("HEIGHT_NOT_ONE".into()),
        AccountInputKind::Ack(_)
        | AccountInputKind::Dispute(_)
        | AccountInputKind::BoardHankoRefresh(_) => Some("FRAME_REQUIRED".into()),
    }
}

/// Construct the exact local H=0 shell for a previously unknown peer, using
/// owner policy for every field the peer is not allowed to choose. This value
/// is only a replay candidate: the caller has checked `inbound_genesis_refusal`
/// and must still authenticate and commit the H=1 frame.
pub(crate) fn inbound_genesis_account(
    account_id: AccountId,
    owner_entity_id: [u8; 32],
    input: &AccountInput,
    policy: &crate::EntityAccountGenesisPolicy,
) -> Result<AccountConsensus, BatchError> {
    let invalid = |detail: &str| BatchError::InboundGenesis {
        account_id,
        detail: detail.to_string(),
    };
    if policy.public_pinned {
        return Err(invalid("PUBLIC_PINNED_FORBIDDEN"));
    }
    if policy.min_own_response_seconds == 0 {
        return Err(invalid("DISPUTE_FLOOR_INVALID"));
    }
    let envelope = &input.envelope;
    let seed = build_local_genesis_seed(LocalGenesisSeedParams {
        owner_entity_id,
        account_id,
        domain: policy.expected_domain.clone(),
        watch_seed: envelope
            .watch_seed
            .clone()
            .ok_or_else(|| invalid("WATCH_SEED_REQUIRED"))?,
        dispute_config: envelope.dispute_config,
        clause_evaluator: policy.clause_evaluator,
        public_pinned: false,
        policy_rows: policy.shadow_policy_rows.clone(),
    })?;
    let actual_root = validate_genesis_shadow(account_id, seed.replica.envelope().field("shadow"))?;
    if actual_root != format!("0x{}", hex_of(&policy.shadow_policy_root)) {
        return Err(invalid("POLICY_ROWS_ROOT"));
    }
    Ok(AccountConsensus::new(seed.replica))
}

fn parse_entity_id(bytes: [u8; 32]) -> Result<xln_rscore_engine::EntityId, StateError> {
    xln_rscore_engine::EntityId::parse(&format!("0x{}", hex_of(&bytes)))
}

/// Derive and verify the sole signer identity accepted by both Account stores.
/// The key is usable only when it actually defines this lazy Entity; accepting
/// an arbitrary owner here would produce valid signatures for the wrong board.
pub(crate) fn build_signing_identity(
    entity_id: [u8; 32],
    private_key: [u8; 32],
    signer_id: &str,
) -> Result<SigningIdentity, BatchError> {
    let identity = SigningIdentity::from_key(
        private_key,
        signer_id,
        entity_id,
        1,
        1,
        BoardDelays::default(),
    );
    if !identity.binds_lazy_entity() {
        return Err(BatchError::SignerUnknownEntity {
            entity_id: hex_of(&entity_id),
        });
    }
    Ok(identity)
}

/// The leaf commits agreed Account state plus durable lifecycle authority.
/// Local queue, pending proposal, ACK retry and rollback coordination stay in
/// the resident/checkpoint envelope and therefore cannot move this tree.
pub(crate) fn leaf_root(
    account_id: AccountId,
    account: &AccountConsensus,
) -> Result<[u8; 32], BatchError> {
    account
        .entity_account_leaf()
        .map_err(|error| BatchError::AccountsTree {
            account_id,
            detail: error.to_string(),
        })
}

pub(crate) fn state_error(account_id: AccountId, error: &StateError) -> BatchError {
    BatchError::AccountsTree {
        account_id,
        detail: error.to_string(),
    }
}

fn hex_of(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(output, "{byte:02x}");
    }
    output
}

#[cfg(test)]
mod proposable_settlement_freeze_tests {
    use super::proposable;
    use xln_rscore_engine::{
        AccountConsensus, AccountDisputeConfig, AccountDomain, AccountIdentity, AccountReplica,
        AccountState, AccountStateSeed, AccountTx, CanonicalValue, DepositoryAddress, EntityId,
        TokenId, WatchSeed,
    };

    const LEFT: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const RIGHT: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";

    fn account(workspace: Option<CanonicalValue>, txs: Vec<AccountTx>) -> AccountConsensus {
        let domain = AccountDomain::new(
            31_337,
            DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
        )
        .expect("domain");
        let identity = AccountIdentity::new(
            domain,
            EntityId::parse(LEFT).expect("left"),
            EntityId::parse(RIGHT).expect("right"),
            WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("watch seed"),
        )
        .expect("identity");
        let state = AccountState::restore_full(AccountStateSeed {
            identity,
            dispute_config: AccountDisputeConfig::new(10, 10).expect("dispute config"),
            deltas: Vec::new(),
            locks: Vec::new(),
            j_nonce: 0,
            last_finalized_j_height: 0,
            carried: Default::default(),
            rebalance_fee_policies: Vec::new(),
            swap_offers: Vec::new(),
            lending_intents: Vec::new(),
            pulls: Vec::new(),
            settlement_workspace: workspace,
        })
        .expect("state");
        let replica =
            AccountReplica::new(EntityId::parse(LEFT).expect("owner"), state).expect("replica");
        let mut consensus = AccountConsensus::new(replica);
        consensus
            .admit_txs(txs, "proposable_settlement_freeze_tests")
            .expect("admit");
        consensus
    }

    fn workspace(extra: Vec<(String, CanonicalValue)>) -> CanonicalValue {
        let mut fields = vec![
            (
                "workspaceHash".to_string(),
                CanonicalValue::String(format!("0x{}", "33".repeat(32))),
            ),
            (
                "status".to_string(),
                CanonicalValue::String("awaiting_counterparty".to_string()),
            ),
            ("ops".to_string(), CanonicalValue::Array(Vec::new())),
        ];
        fields.extend(extra);
        CanonicalValue::Object(fields)
    }

    fn signed_workspace() -> CanonicalValue {
        workspace(vec![(
            "settlementHash".to_string(),
            CanonicalValue::String(format!("0x{}", "55".repeat(32))),
        )])
    }

    fn frozen_txs() -> Vec<AccountTx> {
        vec![
            AccountTx::AddDelta {
                token_id: TokenId::new(1).expect("token"),
            },
            AccountTx::SetCreditLimit {
                token_id: TokenId::new(1).expect("token"),
                amount: 5.into(),
            },
        ]
    }

    fn settle_hanko_tx() -> AccountTx {
        AccountTx::SettleTransition {
            data: CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("hanko".into())),
                (
                    "settlementHash".into(),
                    CanonicalValue::String(format!("0x{}", "55".repeat(32))),
                ),
                (
                    "postProof".into(),
                    CanonicalValue::Object(vec![(
                        "disputeHash".into(),
                        CanonicalValue::String(format!("0x{}", "66".repeat(32))),
                    )]),
                ),
            ]),
        }
    }

    fn j_event_claim_tx() -> AccountTx {
        AccountTx::JEventClaim(xln_rscore_engine::JEventClaimTx {
            j_height: 8,
            j_block_hash: [0x88; 32],
            events: vec![xln_rscore_engine::JurisdictionEvent::AccountSettled(
                xln_rscore_engine::AccountSettledEvent {
                    metadata: xln_rscore_engine::JEventMetadata::default(),
                    left_entity: EntityId::parse(LEFT).expect("left"),
                    right_entity: EntityId::parse(RIGHT).expect("right"),
                    token_id: TokenId::new(1).expect("token"),
                    left_reserve: 0.into(),
                    right_reserve: 0.into(),
                    collateral: 100.into(),
                    ondelta: 0.into(),
                    nonce: 1,
                },
            )],
        })
    }

    /// Parity target: core/entity/consensus/account/mempool-eligibility.ts:29-31.
    /// A signed settlement freezes ordinary mutations, so a mempool holding
    /// only frozen kinds is durable retry material and must not wake the
    /// Entity for another Account proposal.
    #[test]
    fn signed_settlement_workspace_makes_a_fully_frozen_mempool_unproposable() {
        assert!(
            !proposable(&account(Some(signed_workspace()), frozen_txs())).expect("proposable"),
            "every queued tx is rejected by the signed-settlement freeze",
        );
    }

    /// The same signed workspace with one exempt transaction stays proposable:
    /// `j_event_claim` and the `hanko`/`submit` settle transitions are exactly
    /// the kinds `getSignedSettlementWorkspaceTxError` lets through.
    #[test]
    fn exempt_transactions_keep_a_frozen_account_proposable() {
        for exempt in [settle_hanko_tx(), j_event_claim_tx()] {
            let mut txs = frozen_txs();
            txs.push(exempt.clone());
            assert!(
                proposable(&account(Some(signed_workspace()), txs)).expect("proposable"),
                "{} survives the freeze",
                exempt.wire_name(),
            );
        }
    }

    /// Regression guard: no workspace, and an unsigned workspace, freeze
    /// nothing. Only `settlementHash`/`leftHanko`/`rightHanko`/
    /// `postSettlementDisputeProof` mark a workspace as signed, and an empty
    /// string or `null` there is absent exactly like TypeScript `!value`.
    #[test]
    fn unsigned_workspace_leaves_eligibility_unchanged() {
        assert!(
            proposable(&account(None, frozen_txs())).expect("proposable"),
            "no workspace freezes nothing",
        );
        assert!(
            proposable(&account(Some(workspace(Vec::new())), frozen_txs())).expect("proposable"),
            "an unsigned workspace freezes nothing",
        );
        for absent in [
            ("settlementHash", CanonicalValue::String(String::new())),
            ("leftHanko", CanonicalValue::String(String::new())),
            ("rightHanko", CanonicalValue::String(String::new())),
            ("postSettlementDisputeProof", CanonicalValue::Null),
        ] {
            assert!(
                proposable(&account(
                    Some(workspace(vec![(absent.0.to_string(), absent.1)])),
                    frozen_txs(),
                ))
                .expect("proposable"),
                "{} must not count as signed",
                absent.0,
            );
        }
    }

    /// Every other marker freezes the same way, so the eligibility gate and
    /// the engine mutation gate cannot disagree about one workspace.
    #[test]
    fn every_signed_marker_freezes_an_ordinary_mempool() {
        for marker in [
            (
                "settlementHash",
                CanonicalValue::String(format!("0x{}", "55".repeat(32))),
            ),
            ("leftHanko", CanonicalValue::String("0x01".into())),
            ("rightHanko", CanonicalValue::String("0x02".into())),
            (
                "postSettlementDisputeProof",
                CanonicalValue::Object(Vec::new()),
            ),
        ] {
            assert!(
                !proposable(&account(
                    Some(workspace(vec![(marker.0.to_string(), marker.1)])),
                    frozen_txs(),
                ))
                .expect("proposable"),
                "{} must freeze the mempool",
                marker.0,
            );
        }
    }

    /// An empty mempool was never proposable; the freeze must not change that
    /// answer in either direction.
    #[test]
    fn empty_mempool_stays_unproposable_with_and_without_a_signed_workspace() {
        assert!(!proposable(&account(None, Vec::new())).expect("proposable"));
        assert!(!proposable(&account(Some(signed_workspace()), Vec::new())).expect("proposable"));
    }
}

#[cfg(test)]
mod inbound_genesis_dispute_config_tests {
    use super::{AccountInput, AccountInputKind, inbound_genesis_account, inbound_genesis_refusal};
    use crate::{AccountId, BatchError, EntityAccountGenesisPolicy};
    use xln_rscore_engine::{
        AccountDisputeConfig, AccountDomain, AccountInputEnvelope, DepositoryAddress, IncomingAck,
        WatchSeed,
    };

    const LOW: [u8; 32] = [0x11; 32];
    const HIGH: [u8; 32] = [0x22; 32];
    const HUB_FLOOR: u32 = 3_600;

    fn domain() -> AccountDomain {
        AccountDomain::new(
            31_337,
            DepositoryAddress::parse(&format!("0x{}", "88".repeat(20))).expect("depository"),
        )
        .expect("domain")
    }

    /// `own`/`peer` are the receiver's and the proposer's windows; the owner
    /// is left when `owner_is_left`, so both orientations map them correctly.
    fn first_input(
        owner_is_left: bool,
        own: u64,
        peer: u64,
        floor: u32,
    ) -> (
        AccountId,
        [u8; 32],
        AccountInput,
        EntityAccountGenesisPolicy,
    ) {
        let (owner, from) = if owner_is_left {
            (LOW, HIGH)
        } else {
            (HIGH, LOW)
        };
        let (left, right) = if owner_is_left {
            (own, peer)
        } else {
            (peer, own)
        };
        let input = AccountInput {
            envelope: AccountInputEnvelope {
                from_entity_id: from,
                to_entity_id: owner,
                domain: domain(),
                dispute_config: AccountDisputeConfig::new(left, right).expect("config"),
                watch_seed: Some(
                    WatchSeed::parse(&format!("0x{}", "99".repeat(32))).expect("seed"),
                ),
            },
            kind: AccountInputKind::Ack(IncomingAck {
                height: 1,
                frame_hash: [0; 32],
                frame_hanko: None,
                dispute: None,
            }),
        };
        let policy = EntityAccountGenesisPolicy {
            expected_domain: domain(),
            shadow_policy_root: [0; 32],
            shadow_policy_rows: Vec::new(),
            clause_evaluator: [0; 20],
            public_pinned: false,
            min_own_response_seconds: floor,
        };
        (AccountId::from_bytes(from), owner, input, policy)
    }

    fn detail(owner_is_left: bool, own: u64, peer: u64, floor: u32) -> String {
        let (account_id, owner, input, policy) = first_input(owner_is_left, own, peer, floor);
        inbound_genesis_refusal(account_id, owner, &input, &policy)
            .expect("a first input without its H=1 frame is never accepted")
    }

    #[test]
    fn own_window_below_the_trusted_floor_is_rejected_in_both_orientations() {
        for owner_is_left in [true, false] {
            for own in [0, 1, u64::from(HUB_FLOOR) - 1] {
                assert_eq!(
                    detail(owner_is_left, own, 86_400, HUB_FLOOR),
                    format!("DISPUTE_CONFIG_OWN_WINDOW_BELOW_FLOOR:{own}:{HUB_FLOOR}"),
                );
            }
        }
    }

    #[test]
    fn own_window_at_the_floor_passes_even_when_the_peer_waives_its_own() {
        // The clock check passes; the next gate (frame kind) decides.
        for owner_is_left in [true, false] {
            assert_eq!(
                detail(owner_is_left, u64::from(HUB_FLOOR), 0, HUB_FLOOR),
                "FRAME_REQUIRED"
            );
        }
    }

    #[test]
    fn a_zero_floor_is_never_trusted() {
        let (account_id, owner, input, policy) = first_input(true, 10, 10, 0);
        assert!(matches!(
            inbound_genesis_account(account_id, owner, &input, &policy),
            Err(BatchError::InboundGenesis { detail, .. }) if detail == "DISPUTE_FLOOR_INVALID"
        ));
    }
}
