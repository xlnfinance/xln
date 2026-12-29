//! The account replica as consensus sees it: financial state plus the frames
//! and the mempool around it.
//!
//! Parity target: the `AccountReplica` fields in core/types/account.ts that
//! Account consensus owns — `mempool`, `pendingFrame`, `currentFrame`,
//! `currentHeight`, `rollbackCount`, `lastRollbackFrameHash`. The financial
//! state stays in `AccountReplica` so executing a transaction never copies the
//! queue.

use std::{
    collections::{BTreeSet, HashSet},
    sync::Arc,
};

use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use crate::consensus::frame::hash::{
    AccountFrame, GENESIS_PREV_FRAME_HASH, canonical_tx_value, wire_tx_value,
};
use crate::consensus::proposal::propose::{WindowExecution, execute_window};
use crate::dispute::is_executable_account_nonce;
use crate::error::StateError;
use crate::input::mempool::{
    assert_mempool_admission, assert_mempool_within_limit, is_deduplicated_on_restore,
};
use crate::j_claims::{LocalClaimPlan, canonical_claim_tx, plan_local_claim};
use crate::state::account_replica_shell::AccountEnvelope;
use crate::tx::apply_types::AccountConsensusEffect;
use crate::tx::handlers::settlement::{drop_stale_hankos, stale_queued_hanko};
use crate::{AccountIdentity, AccountRejection, AccountReplica, AccountTx, Side};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountDisputeStartedFinality {
    pub active_dispute: CanonicalValue,
    pub j_nonce: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountDisputeFinality {
    pub finalized_j_nonce: u64,
    pub finalized_token_ids: Vec<crate::TokenId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountDisputeFinalityResult {
    pub had_active_dispute: bool,
    pub had_settlement_workspace: bool,
    pub removed_settlement_txs: usize,
}

fn number(value: u64) -> Result<CanonicalValue, StateError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|error| StateError::Envelope(error.to_string()))
}

/// Exact local-admission identity, including settlement witnesses that the
/// frame hash deliberately omits. TypeScript fingerprints the complete tx
/// payload here as well; using `canonical_tx_value` would wrongly collapse two
/// distinct `settle_transition` envelopes before their Hankos are certified.
fn local_admission_identity(tx: &AccountTx) -> Result<Option<Vec<u8>>, StateError> {
    if matches!(tx, AccountTx::DirectPayment { .. }) {
        return Ok(None);
    }
    xln_rscore_protocol::encode_account_state_value(&wire_tx_value(tx)?)
        .map(Some)
        .map_err(|error| StateError::AccountStateRoot(error.to_string()))
}

fn is_dispute_evidence_tx(tx: &AccountTx) -> bool {
    matches!(
        tx,
        AccountTx::SwapResolve { .. } | AccountTx::CrossPullClose { .. }
    )
}

/// FX-3 (proofs/fixes.md, decision D4): one enqueue row rejected at
/// admission, reported as typed data while the rest of the batch is admitted.
/// The enqueue counterpart of the proposal path's `DroppedTx`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdmissionRejection {
    pub index: usize,
    pub rejection: AccountRejection,
}

/// Summary of one local admission batch: how many rows entered the queue,
/// how many were idempotent duplicates, and the typed rejection for each
/// conflicting row. Malformed batches and store failures stay whole-batch
/// `Err`; only the adversarial-evidence verdict lives here, so the account
/// always continues.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AccountAdmission {
    pub admitted: usize,
    pub duplicates: usize,
    pub rejections: Vec<AdmissionRejection>,
}

/// An acknowledgement this side sent for the counterparty's frame. Recovery
/// retains the exact bytes because a proposal may carry it and an ACK retry
/// must be identical; delivery progress does not enter the Entity root.
///
/// Parity target: `lastOutboundAckFrame` and the `ack` half of
/// `pendingAccountInput` (core/types/account.ts).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutboundAck {
    pub height: u64,
    pub frame_hash: [u8; 32],
    /// The exact frame certificate this side sent to the counterparty.
    ///
    /// Durable recovery retains the certificate so a retry after a crash
    /// resends the original Hanko rather than signing historical evidence.
    pub frame_hanko: Vec<u8>,
    /// The recovery proof the acknowledgement carried. The counterparty needs
    /// it to hold the state it just committed.
    pub dispute: Option<DisputeDraft>,
}

/// The counterparty's own recovery proof, as it arrived and was checked.
///
/// Parity target: `counterpartyDisputeProofHanko`, `counterpartyDisputeHash`,
/// `counterpartyDisputeProofBodyHash`, `counterpartyDisputeProofNonce` and
/// `counterpartyDisputeProofProposerIsLeft` (core/types/account.ts), stored
/// together by `storeCounterpartyDisputeHanko`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CounterpartyDispute {
    pub hanko: Option<Vec<u8>>,
    /// The exact digest claimed by the peer. Verification independently
    /// rebuilds it from the Account identity and rejects any mismatch before
    /// authenticating or retaining the witness.
    pub hash: [u8; 32],
    pub proof_body_hash: [u8; 32],
    pub nonce: u64,
    pub proposer_is_left: bool,
}

impl CounterpartyDispute {
    /// See [`DisputeDraft::rank`].
    pub(crate) const fn rank(&self) -> (u64, bool) {
        (self.nonce, self.proposer_is_left)
    }
}

/// The unsigned recovery proof this account currently stands behind: what a
/// validator would sign to start a dispute at this state.
///
/// Parity target: `currentDisputeHash`, `currentDisputeProofBodyHash`,
/// `currentDisputeProofNonce` and `currentDisputeProofProposerIsLeft`
/// (core/types/account.ts), replaced together by `replaceLocalDisputeDraft`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisputeDraft {
    /// Exact local certificate once the parent Entity commits this proof.
    /// Absent only inside the in-flight Entity candidate before certification.
    /// The Account leaf deliberately excludes these bytes.
    pub hanko: Option<Vec<u8>>,
    pub hash: [u8; 32],
    pub proof_body_hash: [u8; 32],
    pub nonce: u64,
    pub proposer_is_left: bool,
}

impl DisputeDraft {
    pub(crate) fn unsigned(
        identity: &AccountIdentity,
        proof_body_hash: [u8; 32],
        nonce: u64,
        proposer_is_left: bool,
    ) -> Self {
        Self {
            hanko: None,
            hash: crate::dispute::dispute_proof_hash(
                identity.domain().chain_id(),
                identity.domain().depository_address().bytes(),
                identity.entity(Side::Left).as_bytes(),
                identity.entity(Side::Right).as_bytes(),
                nonce,
                proposer_is_left,
                &proof_body_hash,
                identity.watch_seed().bytes(),
            ),
            proof_body_hash,
            nonce,
            proposer_is_left,
        }
    }

    /// The contract accepts a proof as an answer to one of a lower rank: the
    /// nonce decides, and LEFT wins a tie. No proof at all ranks `(0, false)`.
    ///
    /// Parity target: `beatsDisputeProof` (core/account/consensus/dispute/hanko.ts).
    pub(crate) const fn rank(&self) -> (u64, bool) {
        (self.nonce, self.proposer_is_left)
    }
}

fn attach_matching_dispute(
    slot: &mut Option<DisputeDraft>,
    hash: [u8; 32],
    hanko: &[u8],
) -> Result<bool, StateError> {
    let Some(draft) = slot.as_mut().filter(|draft| draft.hash == hash) else {
        return Ok(false);
    };
    match draft.hanko.as_deref() {
        Some(existing) if existing == hanko => Ok(false),
        Some(_) => Err(StateError::Signing(
            "LOCAL_DISPUTE_HANKO_CONFLICT".to_string(),
        )),
        None => {
            draft.hanko = Some(hanko.to_vec());
            Ok(true)
        }
    }
}

/// What a lost collision put back on the queue.
///
/// The publisher names it in the events the Entity frame commits, so the
/// counts travel with the verdict rather than being recomputed from a copy of
/// the account.
#[derive(Clone, Copy, Debug)]
pub struct RolledBackProposal {
    pub height: u64,
    pub restored: usize,
    pub proposed: usize,
}

impl RolledBackProposal {
    /// The text the Entity frame commits.
    pub fn event(&self) -> String {
        format!(
            "🔄 ROLLBACK: Discarded our frame {}, restored {}/{} txs to mempool",
            self.height, self.restored, self.proposed,
        )
    }
}

/// A frame both sides have committed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommittedFrame {
    /// The complete frame, not only its binding. Exact recovery must preserve
    /// the transaction/delta body the canonical Account document stores.
    pub frame: AccountFrame,
    pub state_hash: [u8; 32],
}

/// Our own proposal, signed and sent, waiting for the peer's ack. The
/// candidate is the state it commits to, kept so the ack applies without
/// replaying the frame.
#[derive(Clone)]
pub struct PendingFrame {
    pub frame: AccountFrame,
    pub state_hash: [u8; 32],
    pub hanko: Vec<u8>,
    pub(crate) candidate: AccountReplica,
    /// What each frame transaction produced, held until the peer acks: an
    /// effect released before the counterparty commits is unenforceable.
    /// Parity target: `rememberProposalForAck`
    /// (core/account/consensus/proposal/propose.ts), which keeps
    /// `candidateEffects` in the prepared commit; the proposal result carries
    /// none, and the ACK path releases them. Rows are rebuilt by replay on
    /// restore, so the checkpoint stores no duplicate effect payload.
    pub(crate) outputs_by_tx: Arc<Vec<Vec<crate::AccountOutput>>>,
    /// Candidate proof activation is released only after the peer authenticates
    /// this frame. Rebuild it from the existing pending transaction on restore.
    pub(crate) consensus_effects: Vec<AccountConsensusEffect>,
    /// The acknowledgement carried by the message that sent this proposal, if
    /// it carried one. Present means the message was a `ack_frame` rather than
    /// a `frame`, which the account leaf commits.
    pub(crate) bundled_ack: Option<OutboundAck>,
    /// The recovery proof this proposal travels with, when it does. The
    /// counterparty needs it to hold the state the frame commits to, and the
    /// account leaf commits the fact that it was sent.
    pub(crate) proposal_dispute: Option<DisputeDraft>,
}

impl PendingFrame {
    /// The ACK half of this exact pending wire input, when it was authored as
    /// `ack_frame` rather than a bare frame.
    pub const fn bundled_ack(&self) -> Option<&OutboundAck> {
        self.bundled_ack.as_ref()
    }

    /// The proof carried by this exact pending proposal.
    pub const fn proposal_dispute(&self) -> Option<&DisputeDraft> {
        self.proposal_dispute.as_ref()
    }

    /// The candidate AccountReplica after applying this pending frame's txs.
    pub const fn candidate(&self) -> &AccountReplica {
        &self.candidate
    }
}

#[derive(Clone)]
pub struct AccountConsensus {
    // A per-execution local policy, refreshed by the Entity before admission.
    // Not part of a signed Account or its checkpoint.
    pub(crate) creditor: Option<Arc<crate::credit_policy::CreditorContext>>,
    replica: AccountReplica,
    mempool: Vec<AccountTx>,
    pending: Option<PendingFrame>,
    // The committed frame is immutable until the next commit. Resident radix
    // candidates clone `AccountConsensus` to preserve the rollback head; an
    // owned frame here copied the complete transaction body on every inbound
    // and outbound visit. Share that immutable body and deep-copy it only at
    // the checkpoint serialization boundary.
    current: Option<Arc<CommittedFrame>>,
    rollback_count: u64,
    last_rollback_frame_hash: Option<[u8; 32]>,
    /// The counterparty's signature over the committed frame — their proposal
    /// Hanko when we accepted their frame, their ack when they accepted ours.
    /// It is the second half of the bilateral certificate, so a later board
    /// rotation can still prove both parties committed this height.
    // Immutable certificates are shared across resident rollback candidates.
    // The checkpoint boundary materializes owned bytes only when persistence
    // is actually due.
    counterparty_frame_hanko: Option<Arc<[u8]>>,
    /// The leaf commits the Hanko's digest. A Hanko is ~1.4 KB of hex and the
    /// leaf is recomputed on every tree put, so the digest is taken once, when
    /// the Hanko is stored — exact by identity, like the memo TypeScript keys
    /// on the Hanko string.
    counterparty_frame_hanko_digest: Option<String>,
    /// The last acknowledgement this side sent, kept for the same reasons
    /// TypeScript keeps it: the next proposal may carry it, and the leaf
    /// commits it until it does.
    last_outbound_ack: Option<OutboundAck>,
    /// The recovery proof this account stands behind, and the next dispute
    /// nonce it will spend. Both are committed in the account leaf, and a
    /// proposal that moves the state moves them with it.
    dispute: Option<DisputeDraft>,
    next_proof_nonce: u64,
    /// The counterparty's proof, and the digest of their signature over it —
    /// the leaf commits the digest, not the kilobyte of hex.
    counterparty_dispute: Option<CounterpartyDispute>,
    counterparty_dispute_hash: Option<[u8; 32]>,
    counterparty_dispute_hanko_digest: Option<String>,
    /// Our own certificate for the committed frame. It is not part of the
    /// Entity leaf, but canonical Account storage persists it and dispute
    /// recovery must not depend on re-signing historical evidence.
    local_committed_frame_hanko: Option<Arc<[u8]>>,
    /// Parent Entity-certified authority for the local owner during the
    /// current execution turn. This is verification context, not Account
    /// state: every parent call replaces it from the certified registry.
    local_board_authority: Option<crate::CertifiedBoardAuthority>,
}

pub(crate) struct ConsensusProofPreview<'a> {
    pub local: Option<&'a DisputeDraft>,
    pub counterparty: Option<&'a CounterpartyDispute>,
    pub next_proof_nonce: u64,
}

impl AccountConsensus {
    pub fn set_creditor_context(
        &mut self,
        context: Option<Arc<crate::credit_policy::CreditorContext>>,
    ) {
        self.creditor = context;
    }

    pub fn new(replica: AccountReplica) -> Self {
        Self {
            creditor: None,
            replica,
            mempool: Vec::new(),
            pending: None,
            current: None,
            rollback_count: 0,
            last_rollback_frame_hash: None,
            counterparty_frame_hanko: None,
            counterparty_frame_hanko_digest: None,
            last_outbound_ack: None,
            dispute: None,
            // TypeScript's canonical H=0 Account genesis starts at nonce 1.
            // Nonce 0 is not a usable proof nonce: proposal/ACK construction
            // already clamps against jNonce + 1, but the Entity account leaf
            // commits this value before the first proposal too.
            next_proof_nonce: 1,
            counterparty_dispute: None,
            counterparty_dispute_hash: None,
            counterparty_dispute_hanko_digest: None,
            local_committed_frame_hanko: None,
            local_board_authority: None,
        }
    }

    pub fn set_local_board_authority(&mut self, authority: Option<crate::CertifiedBoardAuthority>) {
        self.local_board_authority = authority;
    }

    pub(crate) const fn local_board_authority(&self) -> Option<crate::CertifiedBoardAuthority> {
        self.local_board_authority
    }

    pub const fn replica(&self) -> &AccountReplica {
        &self.replica
    }

    /// Consent belongs to the Entity envelope, outside the bilateral state.
    pub fn pin_public_account(&mut self) -> Result<(), StateError> {
        self.replica
            .set_envelope_field("publicPinned", CanonicalValue::Bool(true))
    }

    pub fn set_rebalance_shadow_policy(
        &mut self,
        token_id: crate::TokenId,
        policy: crate::CanonicalValue,
    ) -> Result<(), StateError> {
        self.replica.set_rebalance_shadow_policy(token_id, policy)
    }

    /// `None` releases the marker; a value stamps it. One narrow transition
    /// instead of a generic envelope field writer, so the only reachable
    /// change to this tree is the one the Entity actually intends.
    pub fn set_rebalance_submitted_at(
        &mut self,
        token_id: crate::TokenId,
        submitted_at: Option<u64>,
    ) -> Result<(), StateError> {
        match submitted_at {
            Some(at) => self.replica.set_rebalance_shadow_submitted(token_id, at),
            None => self.replica.clear_rebalance_shadow_submitted(token_id),
        }
    }

    pub fn clear_rebalance_active_quote(&mut self) -> Result<(), StateError> {
        self.replica.clear_rebalance_active_quote()
    }

    pub fn set_entity_rejected_frame_evidence(
        &mut self,
        reason: String,
        frame_hash: [u8; 32],
        frame_hanko: Vec<u8>,
    ) -> Result<(), StateError> {
        self.replica
            .set_rejected_frame_evidence(reason, frame_hash, frame_hanko)
    }

    /// Our unanswered proposal stays through the preparation. The peer may hold our signature for
    /// it and answer the start with it, so the start still has to bind our arguments to that proof.
    fn freeze_for_dispute_preparation(&mut self) {
        self.mempool.retain(|tx| {
            matches!(tx, AccountTx::JEventClaim(_))
                || is_dispute_evidence_tx(tx)
                || tx.is_held_trusted_forward()
        });
    }

    /// On-chain finality owns the economics from here, so the proposal and every J claim are gone.
    /// What the hub took for the payee without a lock stays queued as the record of what it owes.
    /// A held payment inside the unanswered proposal is in doubt: the payee may win with it.
    /// Parity target: `freezeDisputedAccount` (core/account/consensus/dispute/policy.ts).
    fn freeze_disputed(&mut self, retain_optional_evidence: bool) -> Result<(), StateError> {
        let retain = |tx: &AccountTx| retain_optional_evidence && is_dispute_evidence_tx(tx);
        let pending = self
            .pending
            .as_ref()
            .into_iter()
            .flat_map(|pending| pending.frame.txs.iter())
            .filter(|tx| retain(tx))
            .cloned()
            .collect::<Vec<_>>();
        let (owed, mut queued): (Vec<_>, Vec<_>) = std::mem::take(&mut self.mempool)
            .into_iter()
            .partition(AccountTx::is_held_trusted_forward);
        queued.retain(&retain);
        queued.extend(owed);
        self.mempool = queued;
        for tx in pending.into_iter().rev() {
            if !self.mempool.contains(&tx) {
                self.mempool.insert(0, tx);
            }
        }
        assert_mempool_within_limit(self.mempool.len(), 0, "accountConsensus:disputeFreeze")?;
        self.pending = None;
        self.rollback_count = 0;
        self.last_rollback_frame_hash = None;
        Ok(())
    }

    pub fn apply_entity_dispute_started(
        &mut self,
        finality: AccountDisputeStartedFinality,
    ) -> Result<(), StateError> {
        let j_nonce = self.replica.state().j_nonce().max(finality.j_nonce);
        self.replica.state_mut().set_j_nonce(j_nonce);
        self.set_entity_dispute_lifecycle("disputed", None, Some(finality.active_dispute))?;
        self.freeze_disputed(true)
    }

    pub fn apply_entity_dispute_finality(
        &mut self,
        finality: AccountDisputeFinality,
    ) -> Result<AccountDisputeFinalityResult, StateError> {
        let had_active_dispute = self.replica.envelope().field("activeDispute").is_some();
        let had_settlement_workspace = self.replica.state().settlement_workspace().is_some();
        let removed_settlement_txs = self
            .mempool
            .iter()
            .filter(|tx| matches!(tx, AccountTx::SettleTransition { .. }))
            .count();
        self.mempool
            .retain(|tx| !matches!(tx, AccountTx::SettleTransition { .. }));
        let finalized = finality.finalized_token_ids.into_iter().collect();
        self.replica.state_mut().apply_dispute_finality(
            &finalized,
            finality.finalized_j_nonce,
            had_active_dispute,
        )?;
        self.next_proof_nonce = self.next_proof_nonce.max(
            finality
                .finalized_j_nonce
                .checked_add(1)
                .ok_or_else(|| StateError::TransitionFailed("J_NONCE_OVERFLOW".into()))?,
        );
        self.counterparty_dispute = None;
        self.counterparty_dispute_hash = None;
        self.counterparty_dispute_hanko_digest = None;
        self.set_entity_dispute_lifecycle("disputed", None, None)?;
        self.freeze_disputed(false)?;
        Ok(AccountDisputeFinalityResult {
            had_active_dispute,
            had_settlement_workspace,
            removed_settlement_txs,
        })
    }

    pub fn mempool(&self) -> &[AccountTx] {
        &self.mempool
    }

    /// The workspace whose queued Hanko must be signed again, because a peer
    /// frame committed past the nonce it was signed over.
    pub fn stale_settlement_hanko(&self) -> Result<Option<String>, StateError> {
        if self.pending.is_some() {
            return Ok(None);
        }
        let minimum_nonce = self.minimum_safe_settlement_nonce(self.replica.state().j_nonce());
        stale_queued_hanko(&self.replica, minimum_nonce, &self.mempool)
            .map_err(StateError::SettlementWorkspaceCorrupt)
    }

    pub fn drop_stale_settlement_hankos(&mut self) -> Result<bool, StateError> {
        if self.pending.is_some() {
            return Ok(false);
        }
        let minimum_nonce = self.minimum_safe_settlement_nonce(self.replica.state().j_nonce());
        drop_stale_hankos(&self.replica, minimum_nonce, &mut self.mempool)
            .map_err(StateError::SettlementWorkspaceCorrupt)
    }

    pub fn settlement_hanko_draft(&self) -> Result<crate::SettlementHankoDraft, StateError> {
        crate::build_settlement_hanko_draft(&self.replica, &self.settlement_execution_context(None))
            .map_err(StateError::CheckpointRestore)
    }

    pub fn attach_certified_settlement_hanko(
        &mut self,
        draft: crate::SettlementHankoDraft,
        settlement_hanko: Option<&[u8]>,
        dispute_hanko: Option<&[u8]>,
    ) -> Result<(), StateError> {
        let tx = crate::attach_settlement_hanko_witnesses(draft, settlement_hanko, dispute_hanko)
            .map_err(StateError::CheckpointRestore)?;
        let canonical = canonical_tx_value(&tx)?;
        let mut matched = self
            .mempool
            .iter()
            .enumerate()
            .filter_map(|(index, queued)| match canonical_tx_value(queued) {
                Ok(value) if value == canonical => Some(Ok(index)),
                Ok(_) => None,
                Err(error) => Some(Err(error)),
            })
            .collect::<Result<Vec<_>, _>>()?;
        if matched.len() != 1 {
            return Err(StateError::CheckpointRestore(format!(
                "SETTLEMENT_CERTIFIED_HANKO_UNSIGNED_TX_COUNT:{}",
                matched.len()
            )));
        }
        self.mempool[matched.remove(0)] = tx;
        Ok(())
    }

    pub const fn pending(&self) -> Option<&PendingFrame> {
        self.pending.as_ref()
    }

    /// Our proposal that the peer can still answer. A frozen Account keeps its last proposal only
    /// as evidence: it is never sent again, and nobody waits for its ACK.
    pub fn open_proposal(&self) -> Option<&PendingFrame> {
        self.pending
            .as_ref()
            .filter(|_| self.accepts_external_input())
    }

    /// Move the already-verified proposal into the ACK commit. Callers must
    /// finish every fallible authentication and binding check first; cloning
    /// this row copied its candidate state, frame, outputs and Hankos only to
    /// discard the resident original one instruction later.
    pub(crate) fn take_pending(&mut self) -> Option<PendingFrame> {
        self.pending.take()
    }

    pub fn current(&self) -> Option<&CommittedFrame> {
        self.current.as_deref()
    }

    /// Exact local certificate retained for the committed head. A pending
    /// proposal has its own Hanko and must never replace this historical ACK
    /// source.
    pub(crate) fn local_committed_frame_hanko(&self) -> Option<&[u8]> {
        self.local_committed_frame_hanko.as_deref()
    }

    pub(crate) fn counterparty_committed_frame_hanko(&self) -> Option<&[u8]> {
        self.counterparty_frame_hanko.as_deref()
    }

    /// Whether the peer's first seat answers without another signature. An Account without a
    /// common frame does not tell yet.
    pub fn peer_signs_alone(&self) -> Result<bool, xln_rscore_hanko::HankoError> {
        self.counterparty_frame_hanko
            .as_deref()
            .map_or(Ok(true), xln_rscore_hanko::first_seat_signs_alone)
    }

    pub fn current_height(&self) -> u64 {
        self.current.as_ref().map_or(0, |frame| frame.frame.height)
    }

    pub const fn rollback_count(&self) -> u64 {
        self.rollback_count
    }

    /// What the next frame chains to: the literal `genesis` before any frame
    /// is committed, otherwise the committed frame's own hash.
    pub fn prev_frame_hash(&self) -> String {
        self.current.as_ref().map_or_else(
            || GENESIS_PREV_FRAME_HASH.to_string(),
            |frame| format!("0x{}", hex_of(&frame.state_hash)),
        )
    }

    /// Admit local intentions. The limit counts the proposed frame too, so an
    /// unresponsive peer cannot be used to grow the queue.
    ///
    /// An out-of-range policyVersion rejects the whole batch loudly, but a
    /// j-claim that conflicts with committed or earlier queued evidence
    /// rejects only its own row, as typed data — the account continues.
    /// Parity target: `applyAccountEnqueue`'s `admissionRejections`
    /// (core/account/input/local-tx-admission.ts).
    pub fn admit_txs(
        &mut self,
        txs: Vec<AccountTx>,
        context: &'static str,
    ) -> Result<AccountAdmission, StateError> {
        let (admitted, summary) = self.plan_local_admission(&[], txs, context)?;
        self.mempool.extend(admitted);
        Ok(summary)
    }

    /// Entity effects see earlier admissions before the outbound worker writes the queue.
    pub fn plan_local_admission(
        &self,
        staged: &[AccountTx],
        txs: Vec<AccountTx>,
        context: &'static str,
    ) -> Result<(Vec<AccountTx>, AccountAdmission), StateError> {
        // Validate through the canonical frame projection itself. Collapsing
        // every projection error into `UnsupportedFrameTx` hid typed field
        // failures such as an unsafe policyVersion and let admission disagree
        // with `AccountFrame::hash` about the same transaction.
        for tx in &txs {
            canonical_tx_value(tx)?;
        }
        let queued_len = self.mempool.len() + staged.len();
        assert_mempool_within_limit(queued_len, self.pending_tx_count(), context)?;
        let mut summary = AccountAdmission::default();
        let mut admitted: Vec<AccountTx> = Vec::with_capacity(txs.len());
        let mut seen_lifecycle = HashSet::new();
        for queued in self
            .mempool
            .iter()
            .chain(staged)
            .chain(self.pending.iter().flat_map(|pending| &pending.frame.txs))
        {
            if let Some(identity) = local_admission_identity(queued)? {
                seen_lifecycle.insert(identity);
            }
        }
        for (index, tx) in txs.into_iter().enumerate() {
            let tx = match tx {
                AccountTx::JEventClaim(claim) => AccountTx::JEventClaim(canonical_claim_tx(claim)?),
                tx => tx,
            };
            let identity = local_admission_identity(&tx)?;
            if identity
                .as_ref()
                .is_some_and(|identity| seen_lifecycle.contains(identity))
            {
                summary.duplicates += 1;
                continue;
            }
            if let AccountTx::JEventClaim(claim) = &tx {
                let queued = self
                    .mempool
                    .iter()
                    .chain(staged)
                    .chain(self.pending.iter().flat_map(|pending| &pending.frame.txs))
                    .chain(&admitted)
                    .filter_map(|tx| match tx {
                        AccountTx::JEventClaim(claim) => Some(claim),
                        _ => None,
                    });
                let plan = plan_local_claim(
                    self.replica.state(),
                    queued,
                    claim,
                    self.replica.owner_side(),
                )?;
                match plan {
                    LocalClaimPlan::Admit => {}
                    LocalClaimPlan::Duplicate => {
                        summary.duplicates += 1;
                        continue;
                    }
                    LocalClaimPlan::Conflict(rejection) => {
                        summary.rejections.push(AdmissionRejection {
                            index,
                            rejection: AccountRejection::Validation(rejection),
                        });
                        continue;
                    }
                }
            }
            if queued_len + self.pending_tx_count() + admitted.len()
                == crate::input::mempool::ACCOUNT_MEMPOOL_SIZE
            {
                return Err(StateError::MempoolAdmissionRejected {
                    index,
                    maximum: crate::input::mempool::ACCOUNT_MEMPOOL_SIZE,
                });
            }
            if let Some(identity) = identity {
                seen_lifecycle.insert(identity);
            }
            admitted.push(tx);
        }
        assert_mempool_admission(queued_len, self.pending_tx_count(), admitted.len(), context)?;
        summary.admitted = admitted.len();
        Ok((admitted, summary))
    }

    fn pending_tx_count(&self) -> usize {
        self.pending
            .as_ref()
            .map_or(0, |pending| pending.frame.txs.len())
    }

    /// Take the whole queue as the proposal window. The caller returns what it
    /// could not use.
    pub(crate) fn take_mempool(&mut self) -> Vec<AccountTx> {
        std::mem::take(&mut self.mempool)
    }

    pub(crate) fn remove_mempool_multiplicities(
        &mut self,
        consumed: &[AccountTx],
    ) -> Result<(), StateError> {
        for tx in consumed {
            let index = self.mempool.iter().position(|queued| queued == tx).ok_or(
                StateError::TransitionFailed(
                    "ACCOUNT_PROPOSAL_SELECTION_CONSUMED_TX_MISSING".into(),
                ),
            )?;
            self.mempool.remove(index);
        }
        Ok(())
    }

    pub(crate) fn restore_mempool_front(&mut self, txs: Vec<AccountTx>) -> Result<(), StateError> {
        if txs.is_empty() {
            return Ok(());
        }
        let mut next = txs;
        next.extend(std::mem::take(&mut self.mempool));
        assert_mempool_within_limit(next.len(), 0, "accountConsensus:restore")?;
        self.mempool = next;
        Ok(())
    }

    /// Install our proposal, and decide what the message carrying it was: a
    /// bare frame, or a frame carrying the acknowledgement we owe for the
    /// counterparty's previous one. The account leaf commits that choice, so
    /// it is made here rather than at the wire.
    ///
    /// Parity target: `buildOutboundAccountInput`
    /// (core/account/consensus/proposal/finalize.ts) — bundle when the ack is
    /// for this counterparty, one height below the frame, and the account has
    /// committed exactly that height; and drop an ack older than the committed
    /// height, which no later proposal can carry.
    pub(crate) fn set_pending(&mut self, mut pending: PendingFrame) {
        let current_height = self.current_height();
        let bundle = self.last_outbound_ack.as_ref().is_some_and(|ack| {
            ack.height + 1 == pending.frame.height && current_height == ack.height
        });
        if bundle {
            pending.bundled_ack = self.last_outbound_ack.clone();
        } else if self
            .last_outbound_ack
            .as_ref()
            .is_some_and(|ack| ack.height < current_height)
        {
            self.last_outbound_ack = None;
        }
        self.pending = Some(pending);
    }

    /// Remember the acknowledgement we are sending for a frame we just
    /// committed from the counterparty.
    ///
    /// Parity target: `account.lastOutboundAckFrame = material.outboundAck`
    /// (core/account/consensus/index.ts).
    pub(crate) fn note_outbound_ack(
        &mut self,
        height: u64,
        frame_hash: [u8; 32],
        frame_hanko: Vec<u8>,
        dispute: Option<DisputeDraft>,
    ) {
        self.last_outbound_ack = Some(OutboundAck {
            height,
            frame_hash,
            frame_hanko,
            dispute,
        });
    }

    /// The acknowledgement this side still owes or already sent, if any.
    pub fn outbound_ack(&self) -> Option<&OutboundAck> {
        self.last_outbound_ack.as_ref()
    }

    /// Keep the counterparty's proof after the verifier proved that its exact
    /// supplied hash equals the independently rebuilt Account-bound digest.
    ///
    /// Parity target: `storeCounterpartyDisputeHanko`
    /// (core/account/consensus/dispute/hanko.ts), whose `hash` is likewise the
    /// verifier's own.
    pub(crate) fn store_counterparty_dispute(&mut self, dispute: CounterpartyDispute) {
        self.counterparty_dispute_hash = Some(dispute.hash);
        self.counterparty_dispute_hanko_digest = dispute.hanko.as_deref().map(hanko_leaf_digest);
        self.counterparty_dispute = Some(dispute);
    }

    /// The peer's proof that follows a signed settlement, if it is newer than the stored one (TS
    /// `adoptPostSettlementProof`). A signed settlement voids every older proof once it is mined, and its
    /// executor may mine it at any time: a dispute start signed with the older one would revert for ever.
    /// This proof has the same body and is valid whether or not the settlement ever runs.
    pub fn post_settlement_dispute(&self) -> Result<Option<CounterpartyDispute>, StateError> {
        let stored = self
            .counterparty_dispute
            .as_ref()
            .map_or(0, |row| row.nonce);
        let pending =
            crate::tx::handlers::settlement::pending_post_settlement_dispute(&self.replica)
                .map_err(StateError::TransitionFailed)?;
        Ok(pending.filter(|proof| stored < proof.nonce))
    }

    pub fn adopt_post_settlement_dispute(&mut self) -> Result<(), StateError> {
        if let Some(proof) = self.post_settlement_dispute()? {
            self.store_counterparty_dispute(proof);
        }
        Ok(())
    }

    /// Atomically install the witnesses and activation metadata accepted by a
    /// `board_hanko_refresh` control input. The metadata write is fallible, so
    /// it happens before either witness is replaced.
    pub(crate) fn install_counterparty_board_hanko_refresh(
        &mut self,
        frame_hanko: Vec<u8>,
        dispute: Option<CounterpartyDispute>,
        metadata: CanonicalValue,
    ) -> Result<(), StateError> {
        self.set_counterparty_board_refresh(metadata)?;
        self.store_counterparty_hanko(frame_hanko);
        if let Some(dispute) = dispute {
            self.store_counterparty_dispute(dispute);
        }
        Ok(())
    }

    /// Which board epoch and committed frame the peer's Hankos belong to.
    pub(crate) fn set_counterparty_board_refresh(
        &mut self,
        metadata: CanonicalValue,
    ) -> Result<(), StateError> {
        self.replica
            .set_envelope_field("counterpartyBoardHankoRefresh", metadata)
    }

    /// Our certified proof of exactly this state, still live and not older than the peer's.
    fn certified_dispute(
        &self,
        body: [u8; 32],
        proposer_is_left: bool,
        j_nonce: u64,
    ) -> Option<&DisputeDraft> {
        self.dispute.as_ref().filter(|draft| {
            draft.hanko.is_some()
                && draft.proof_body_hash == body
                && draft.proposer_is_left == proposer_is_left
                && draft.nonce > j_nonce
                && self
                    .counterparty_dispute
                    .as_ref()
                    .is_none_or(|peer| draft.nonce >= peer.nonce)
        })
    }

    /// The proof this side sends with the acknowledgement of a frame it just
    /// committed, and the draft it stands behind afterwards.
    ///
    /// Parity target: `buildIncomingAckFrameMaterial` + `storeAckDisputeState`
    /// (core/account/consensus/index.ts). The proof is built for the side that
    /// proposed the frame, because that is the side the contract will check it
    /// against.
    ///
    /// INVARIANT: an ACK signs exactly the proof that it accepts: same nonce, same
    /// proposer side, same ProofBody. A raised nonce would give the proposer a proof
    /// newer than the one we hold, and it could answer our dispute start with it.
    /// Never two bodies at one rank: `counterparty_dispute_requirement_error` has already
    /// refused another body at a rank that either side signed. RIGHT may have signed its
    /// own losing frame at this nonce, but as RIGHT, and the chain puts LEFT above that.
    pub(crate) fn refresh_ack_dispute_draft(
        &mut self,
        committed: &AccountReplica,
        clause_evaluator: &[u8; 20],
        proposer_is_left: bool,
    ) -> Result<Option<DisputeDraft>, StateError> {
        let proof_body_hash = crate::dispute::proof_body_hash(committed, clause_evaluator)?;
        let j_nonce = self.replica.state().j_nonce();
        if let Some(draft) = self.certified_dispute(proof_body_hash, proposer_is_left, j_nonce) {
            // The frame brought no newer proof, or we signed a stronger one
            // ourselves when we refused an earlier frame.
            return Ok(Some(draft.clone()));
        }
        let own_rank = self.dispute.as_ref().map(DisputeDraft::rank);
        let nonce = self
            .counterparty_dispute
            .as_ref()
            .filter(|peer| {
                peer.proof_body_hash == proof_body_hash
                    && peer.proposer_is_left == proposer_is_left
                    && peer.nonce > j_nonce
                    && own_rank.is_none_or(|own| own <= peer.rank())
            })
            .map_or_else(
                || self.minimum_safe_settlement_nonce(j_nonce),
                |peer| peer.nonce,
            );
        if !is_executable_account_nonce(nonce) {
            return Err(StateError::NonceExhausted(nonce));
        }
        let identity = self.replica.state().identity();
        let draft = DisputeDraft::unsigned(identity, proof_body_hash, nonce, proposer_is_left);
        // Our own frame that lost to this one may have used a higher nonce already.
        self.replace_dispute_draft(draft.clone(), self.next_proof_nonce.max(nonce + 1));
        Ok(Some(draft))
    }

    /// A Hanko certifies one exact hash, so the witness for the proof this
    /// replaces does not carry over.
    ///
    /// Parity target: `replaceLocalDisputeDraft`
    /// (core/account/consensus/dispute/hanko.ts).
    pub(crate) fn replace_dispute_draft(&mut self, draft: DisputeDraft, next_proof_nonce: u64) {
        self.dispute = Some(draft);
        self.replica
            .forget_envelope_field("currentDisputeProofHanko");
        self.next_proof_nonce = next_proof_nonce;
    }

    /// Commit a frame: the candidate becomes live state and the frame becomes
    /// the chain head.
    /// Commit the counterparty's frame. Their proposal Hanko is the
    /// certificate; the rollback bookkeeping is untouched, because accepting
    /// their frame is not what settles a collision we lost.
    ///
    /// Parity target: the receiver commit in core/account/consensus/index.ts,
    /// which sets `counterpartyFrameHanko` and leaves `rollbackCount` and
    /// `lastRollbackFrameHash` alone.
    pub(crate) fn commit_from_peer(
        &mut self,
        candidate: AccountReplica,
        frame: &AccountFrame,
        state_hash: [u8; 32],
        counterparty_hanko: Vec<u8>,
        local_hanko: Vec<u8>,
    ) {
        self.install_commit(candidate, frame, state_hash);
        self.store_counterparty_hanko(counterparty_hanko);
        self.local_committed_frame_hanko = Some(Arc::from(local_hanko));
    }

    /// Commit our own frame on the peer's ack. Their ack is the certificate,
    /// and one rollback is settled by it.
    ///
    /// Parity target: `installPendingFrameCommit`
    /// (core/account/consensus/incoming/ack-commit.ts):
    /// `rollbackCount = max(0, rollbackCount - 1)`, and the rollback hash is
    /// dropped only when the count reaches zero.
    pub(crate) fn commit_from_ack(
        &mut self,
        candidate: AccountReplica,
        frame: &AccountFrame,
        state_hash: [u8; 32],
        ack_hanko: Vec<u8>,
        local_hanko: Vec<u8>,
    ) {
        self.install_commit(candidate, frame, state_hash);
        self.store_counterparty_hanko(ack_hanko);
        self.local_committed_frame_hanko = Some(Arc::from(local_hanko));
        // Parity target: the same drop in `installPendingFrameCommit`
        // (core/account/consensus/incoming/ack-commit.ts).
        if self
            .last_outbound_ack
            .as_ref()
            .is_some_and(|ack| ack.height < frame.height)
        {
            self.last_outbound_ack = None;
        }
        self.rollback_count = self.rollback_count.saturating_sub(1);
        if self.rollback_count == 0 {
            self.last_rollback_frame_hash = None;
        }
    }

    fn store_counterparty_hanko(&mut self, hanko: Vec<u8>) {
        self.counterparty_frame_hanko_digest = Some(hanko_leaf_digest(&hanko));
        self.counterparty_frame_hanko = Some(Arc::from(hanko));
    }

    /// Only the bilateral state comes from the candidate. Everything private
    /// to this Entity (rebalance policy and markers, dispute lifecycle, board
    /// refresh) keeps moving while an ack is outstanding and stays as it is.
    ///
    /// Parity target: `applyPendingFrameTransactions`
    /// (core/account/consensus/incoming/ack-commit.ts).
    fn install_commit(
        &mut self,
        mut candidate: AccountReplica,
        frame: &AccountFrame,
        state_hash: [u8; 32],
    ) {
        candidate.keep_private_fields_of(&self.replica);
        self.replica = candidate;
        self.current = Some(Arc::new(CommittedFrame {
            frame: frame.clone(),
            state_hash,
        }));
        self.pending = None;
        self.prune_committed_htlc_lock_replays(frame);
    }

    /// Once a resolve is bilaterally committed, retrying the same lock can
    /// never become valid again. Keep this envelope cleanup at the Account
    /// commit boundary so receiver and ACK commits, resident workers and the
    /// sequential engine all preserve the same FIFO queue.
    fn prune_committed_htlc_lock_replays(&mut self, frame: &AccountFrame) {
        let resolved: BTreeSet<&str> = frame
            .txs
            .iter()
            .filter_map(|tx| match tx {
                AccountTx::HtlcResolve(resolve) => Some(resolve.lock_id.as_str()),
                _ => None,
            })
            .collect();
        if resolved.is_empty() {
            return;
        }
        self.mempool.retain(|tx| match tx {
            AccountTx::HtlcLock(lock) => !resolved.contains(lock.lock_id.as_str()),
            _ => true,
        });
    }

    /// Discard our own unacknowledged proposal and put its transactions back
    /// at the front of the queue.
    ///
    /// Parity target: `rollbackPendingFrame`
    /// (core/account/consensus/incoming/collision.ts). Reached only because the
    /// LEFT entity's frame won a collision or the peer signed a refusal, never
    /// because time passed.
    pub(crate) fn rollback_pending(&mut self) -> Result<Option<RolledBackProposal>, StateError> {
        let Some(pending) = self.pending.as_ref() else {
            return Ok(None);
        };
        let discarded_height = pending.frame.height;
        let proposed = pending.frame.txs.len();
        let mut restored: Vec<AccountTx> = Vec::with_capacity(pending.frame.txs.len());
        for tx in &pending.frame.txs {
            let duplicate = is_deduplicated_on_restore(tx)
                && (self.mempool.iter().any(|queued| queued == tx)
                    || restored.iter().any(|queued| queued == tx));
            if duplicate {
                continue;
            }
            restored.push(tx.clone());
        }
        // The queue check comes before the proposal is discarded: a rollback
        // that failed halfway would leave the transactions in neither place.
        assert_mempool_within_limit(
            restored.len() + self.mempool.len(),
            0,
            "accountConsensus:rollback",
        )?;
        self.pending = None;
        let count = restored.len();
        self.restore_mempool_front(restored)?;
        self.rollback_count = (self.rollback_count + 1).max(1);
        Ok(Some(RolledBackProposal {
            height: discarded_height,
            restored: count,
            proposed,
        }))
    }

    /// Discard peer-refused openings and credit intents while restoring any other
    /// txs to the front of the mempool. Returns the text the Entity frame commits.
    ///
    /// Parity target: `evictRefusedPendingFrame`
    /// (core/account/consensus/incoming/collision.ts).
    pub(crate) fn evict_refused_pending(&mut self) -> Option<(String, Vec<AccountTx>)> {
        let pending = self.pending.take()?;
        let height = pending.frame.height;
        let proposed = pending.frame.txs.len();
        let mut evicted = Vec::new();
        let mut restored = Vec::new();
        for tx in pending.frame.txs {
            // The payer has paid the hub's leg of a Trusted payment already, so it stays queued.
            if super::incoming::deadline::is_incoming_credit_gated(&tx)
                && !tx.is_held_trusted_forward()
            {
                evicted.push(tx);
            } else {
                let duplicate = is_deduplicated_on_restore(&tx)
                    && (self.mempool.iter().any(|queued| queued == &tx)
                        || restored.iter().any(|queued| queued == &tx));
                if !duplicate {
                    restored.push(tx);
                }
            }
        }
        let count = restored.len();
        if !restored.is_empty() {
            let _ = self.restore_mempool_front(restored);
        }
        self.last_rollback_frame_hash = None;
        self.rollback_count = (self.rollback_count + 1).max(1);
        let event = if count > 0 {
            format!(
                "🚫 REFUSED: Discarded our frame {height}, evicted {} credit tx(s), \
                 restored {count} tx(s) to mempool",
                evicted.len()
            )
        } else {
            format!("🚫 REFUSED: Discarded our frame {height}, evicted {proposed} tx(s)")
        };
        Some((event, evicted))
    }

    pub const fn dispute(&self) -> Option<&DisputeDraft> {
        self.dispute.as_ref()
    }

    pub const fn counterparty_dispute(&self) -> Option<&CounterpartyDispute> {
        self.counterparty_dispute.as_ref()
    }

    fn set_entity_dispute_lifecycle(
        &mut self,
        status: &str,
        dispute_prepare: Option<CanonicalValue>,
        active_dispute: Option<CanonicalValue>,
    ) -> Result<(), StateError> {
        if !matches!(status, "active" | "dispute_preparing" | "disputed") {
            return Err(StateError::Envelope(format!(
                "ACCOUNT_DISPUTE_STATUS_INVALID:{status}"
            )));
        }
        self.replica
            .set_envelope_field("status", CanonicalValue::String(status.to_string()))?;
        match dispute_prepare {
            Some(value) => self.replica.set_envelope_field("disputePrepare", value)?,
            None => self.replica.forget_envelope_field("disputePrepare"),
        }
        match active_dispute {
            Some(value) => self.replica.set_envelope_field("activeDispute", value)?,
            None => self.replica.forget_envelope_field("activeDispute"),
        }
        Ok(())
    }

    /// Apply the Entity-owned dispute shell atomically to the resident Account.
    /// These fields are outside the bilateral AccountState, but are committed
    /// by the parent Entity leaf. Keeping one typed entry point prevents a
    /// generic Entity-side field writer from becoming a second Account path.
    pub fn replace_entity_dispute_lifecycle(
        &mut self,
        status: &str,
        dispute_prepare: Option<CanonicalValue>,
        active_dispute: Option<CanonicalValue>,
    ) -> Result<(), StateError> {
        let previous_status = self
            .replica
            .envelope()
            .field("status")
            .and_then(|value| match value {
                CanonicalValue::String(value) => Some(value.clone()),
                _ => None,
            })
            .unwrap_or_else(|| "active".into());
        self.set_entity_dispute_lifecycle(status, dispute_prepare, active_dispute)?;
        if previous_status == status {
            // Counter-dispute, hash-recovery and finalize-queued updates only
            // replace Entity metadata. Re-freezing an already disputed
            // Account would silently erase transformer evidence accumulated
            // after the initial freeze.
            return Ok(());
        }
        match status {
            "dispute_preparing" => {
                self.freeze_for_dispute_preparation();
                Ok(())
            }
            // The start has already bound every argument it needs.
            "disputed" => self.freeze_disputed(false),
            "active" => Ok(()),
            _ => unreachable!("validated dispute lifecycle status"),
        }
    }

    /// Whether ordinary peer AccountInput may enter ACK/replay processing.
    /// Jurisdiction bookkeeping uses typed Entity-owned lifecycle/finality
    /// mutations and therefore does not cross this bilateral ingress gate.
    pub fn accepts_external_input(&self) -> bool {
        match self.replica.envelope().field("status") {
            None => true,
            Some(CanonicalValue::String(status)) => status == "active",
            Some(_) => false,
        }
    }

    /// Commit one authenticated remote-book removal ACK into the existing
    /// preparation shell. The exact pending list is Entity-owned; Account
    /// financial state and bilateral frame history are untouched.
    pub fn confirm_dispute_book_removal(&mut self, order_id: &str) -> Result<(), StateError> {
        let status = match self.replica.envelope().field("status") {
            Some(CanonicalValue::String(value)) => value.as_str(),
            _ => "active",
        };
        if status != "dispute_preparing" {
            return Err(StateError::Envelope(format!(
                "DISPUTE_BOOK_REMOVAL_ACCOUNT_NOT_PREPARING:{order_id}:{status}"
            )));
        }
        let mut preparation = self
            .replica
            .envelope()
            .field("disputePrepare")
            .cloned()
            .ok_or_else(|| StateError::Envelope("DISPUTE_PREPARE_MISSING".into()))?;
        let CanonicalValue::Object(fields) = &mut preparation else {
            return Err(StateError::Envelope("DISPUTE_PREPARE_OBJECT".into()));
        };
        let pending_index = fields
            .iter()
            .position(|(name, _)| name == "pendingOrderbookRemovalIds")
            .ok_or_else(|| {
                StateError::Envelope(format!("DISPUTE_BOOK_REMOVAL_NOT_PENDING:{order_id}"))
            })?;
        let CanonicalValue::Array(pending) = &mut fields[pending_index].1 else {
            return Err(StateError::Envelope(
                "DISPUTE_PENDING_ORDERBOOK_REMOVALS_ARRAY".into(),
            ));
        };
        let before = pending.len();
        pending
            .retain(|value| !matches!(value, CanonicalValue::String(value) if value == order_id));
        if pending.len() == before {
            return Err(StateError::Envelope(format!(
                "DISPUTE_BOOK_REMOVAL_NOT_PENDING:{order_id}"
            )));
        }
        if pending.is_empty() {
            fields.remove(pending_index);
        }
        self.replica
            .set_envelope_field("disputePrepare", preparation)
    }

    pub const fn next_proof_nonce(&self) -> u64 {
        self.next_proof_nonce
    }

    /// Parity target: `getMinimumSafeSettlementNonce`
    /// (core/protocol/settlement/operations.ts).
    pub(crate) fn minimum_safe_settlement_nonce(&self, j_nonce: u64) -> u64 {
        j_nonce
            .saturating_add(1)
            .max(self.next_proof_nonce)
            .max(
                self.dispute
                    .as_ref()
                    .map(|proof| proof.nonce)
                    .unwrap_or(0)
                    .saturating_add(1),
            )
            .max(
                self.counterparty_dispute
                    .as_ref()
                    .map(|proof| proof.nonce)
                    .unwrap_or(0)
                    .saturating_add(1),
            )
    }

    pub(crate) fn settlement_execution_context(
        &self,
        proposer_board_authority: Option<crate::CertifiedBoardAuthority>,
    ) -> crate::SettlementExecutionContext {
        crate::SettlementExecutionContext {
            next_proof_nonce: self.next_proof_nonce,
            current_dispute_proof_nonce: self.dispute.as_ref().map(|proof| proof.nonce),
            counterparty_dispute_proof_nonce: self
                .counterparty_dispute
                .as_ref()
                .map(|proof| proof.nonce),
            proposer_board_authority,
            replays_own_proposal: false,
        }
    }

    pub(crate) fn apply_consensus_effects(
        &mut self,
        effects: &[AccountConsensusEffect],
    ) -> Result<(), StateError> {
        let preview = self.preview_consensus_effects(effects)?;
        let local = preview
            .local
            .filter(|row| self.dispute.as_ref().map_or(0, |old| old.nonce) < row.nonce)
            .cloned();
        let counterparty = preview
            .counterparty
            .filter(|row| {
                self.counterparty_dispute
                    .as_ref()
                    .map_or(0, |old| old.nonce)
                    < row.nonce
            })
            .cloned();
        let next_proof_nonce = preview.next_proof_nonce;
        if let Some(local) = local {
            self.dispute = Some(local);
        }
        if let Some(counterparty) = counterparty {
            self.store_counterparty_dispute(counterparty);
        }
        self.next_proof_nonce = next_proof_nonce;
        for effect in effects {
            if let AccountConsensusEffect::ReleaseRebalanceSubmission(token_id) = effect {
                self.replica.clear_rebalance_shadow_submitted(*token_id)?;
            }
        }
        Ok(())
    }

    pub(crate) fn preview_consensus_effects<'a>(
        &'a self,
        effects: &'a [AccountConsensusEffect],
    ) -> Result<ConsensusProofPreview<'a>, StateError> {
        let mut preview = ConsensusProofPreview {
            local: self.dispute.as_ref(),
            counterparty: self.counterparty_dispute.as_ref(),
            next_proof_nonce: self.next_proof_nonce,
        };
        for effect in effects {
            match effect {
                AccountConsensusEffect::ActivatePostSettlementProof {
                    local,
                    counterparty,
                    next_proof_nonce,
                } => {
                    if let Some(current) = preview.local.filter(|row| row.nonce == local.nonce)
                        && (current.hash != local.hash
                            || current.proof_body_hash != local.proof_body_hash
                            || current.proposer_is_left != local.proposer_is_left)
                    {
                        return Err(StateError::TransitionFailed(format!(
                            "POST_SETTLEMENT_LOCAL_PROOF_EQUIVOCATION:{}",
                            local.nonce
                        )));
                    }
                    if local.hanko.is_some()
                        && preview.local.map_or(0, |row| row.nonce) < local.nonce
                    {
                        preview.local = Some(local);
                    }
                    if let Some(current) = preview
                        .counterparty
                        .filter(|row| row.nonce == counterparty.nonce)
                        && (current.hash != counterparty.hash
                            || current.proof_body_hash != counterparty.proof_body_hash
                            || current.proposer_is_left != counterparty.proposer_is_left)
                    {
                        return Err(StateError::TransitionFailed(format!(
                            "POST_SETTLEMENT_COUNTERPARTY_PROOF_EQUIVOCATION:{}",
                            counterparty.nonce
                        )));
                    }
                    if counterparty.hanko.is_some()
                        && preview.counterparty.map_or(0, |row| row.nonce) < counterparty.nonce
                    {
                        preview.counterparty = Some(counterparty.as_ref());
                    }
                    preview.next_proof_nonce = preview.next_proof_nonce.max(*next_proof_nonce);
                }
                AccountConsensusEffect::ReleaseRebalanceSubmission(_) => {}
            }
        }
        Ok(preview)
    }

    /// Stand behind a new recovery proof for the state this frame commits to.
    ///
    /// Parity target: `buildDisputeProjection` + `persistDisputeProjection`
    /// (core/account/consensus/proposal/proof.ts).
    pub(crate) fn refresh_dispute_draft(
        &mut self,
        candidate: &AccountReplica,
        clause_evaluator: &[u8; 20],
        candidate_next_proof_nonce: u64,
    ) -> Result<Option<DisputeDraft>, StateError> {
        let proof_body_hash = crate::dispute::proof_body_hash(candidate, clause_evaluator)?;
        let j_nonce = candidate.state().j_nonce();
        let proposer_is_left = candidate.owner_side() == crate::state::identity::Side::Left;
        // A proposal goes above every known proof, also with an unchanged body: at the
        // nonce of the last ACK it would look like a frame that the peer has refused.
        if let Some(draft) = self
            .certified_dispute(proof_body_hash, proposer_is_left, j_nonce)
            .filter(|draft| {
                self.counterparty_dispute
                    .as_ref()
                    .is_none_or(|peer| draft.nonce > peer.nonce)
            })
        {
            return Ok(Some(draft.clone()));
        }
        let nonce = self
            .minimum_safe_settlement_nonce(j_nonce)
            .max(candidate_next_proof_nonce);
        if !is_executable_account_nonce(nonce) {
            return Err(StateError::NonceExhausted(nonce));
        }
        let identity = candidate.state().identity();
        let draft = DisputeDraft::unsigned(identity, proof_body_hash, nonce, proposer_is_left);
        self.replace_dispute_draft(draft.clone(), nonce + 1);
        Ok(Some(draft))
    }

    /// Retain the exact Hanko returned by `SigningIdentity::sign_frame_with_raw`.
    ///
    /// This is deliberately crate-private and accepts only a locally authored
    /// witness from the two immediate signing call sites. Recovering that
    /// signature again here repeated a full ECDSA verification without adding
    /// an authority boundary: untrusted peer Hankos are verified before they
    /// can reach either caller. The matching draft hash still prevents a
    /// witness from being attached to another proof.
    pub(crate) fn attach_locally_signed_dispute_hanko(
        &mut self,
        hash: [u8; 32],
        hanko: Vec<u8>,
    ) -> Result<bool, StateError> {
        if hanko.is_empty() {
            return Err(StateError::Signing("LOCAL_DISPUTE_HANKO_EMPTY".to_string()));
        }
        let mut changed = attach_matching_dispute(&mut self.dispute, hash, &hanko)?;
        if let Some(ack) = &mut self.last_outbound_ack {
            changed |= attach_matching_dispute(&mut ack.dispute, hash, &hanko)?;
        }
        if let Some(pending) = &mut self.pending {
            changed |= attach_matching_dispute(&mut pending.proposal_dispute, hash, &hanko)?;
            if let Some(ack) = &mut pending.bundled_ack {
                changed |= attach_matching_dispute(&mut ack.dispute, hash, &hanko)?;
            }
        }
        if !changed {
            return Err(StateError::Signing(
                "LOCAL_DISPUTE_HANKO_UNREFERENCED".to_string(),
            ));
        }
        Ok(changed)
    }

    pub(crate) const fn note_rollback_winner(&mut self, state_hash: [u8; 32]) {
        self.last_rollback_frame_hash = Some(state_hash);
    }

    /// The payee refused our last frame and nothing has committed since: our last proof is of the
    /// refused state, the payee's is of the committed one. A new try now would get the same
    /// refusal. RIGHT signs a refused frame once more first; its marker allows that.
    /// Parity target: `payeeRefusedLast` (core/account/consensus/held-forward.ts).
    pub(crate) fn payee_refused_last(&self) -> bool {
        let (Some(own), Some(refusal)) = (&self.dispute, &self.counterparty_dispute) else {
            return false;
        };
        self.pending.is_none()
            && own.proof_body_hash != refusal.proof_body_hash
            && self.last_rollback_frame_hash != Some(refusal.hash)
    }

    /// Nothing can move this leg before the Account changes, so it is no work.
    /// Parity target: `heldForwardWaits` (same file).
    pub fn held_forward_waits(&self, tx: &AccountTx) -> bool {
        let AccountTx::DirectPayment {
            token_id, amount, ..
        } = tx
        else {
            return false;
        };
        tx.is_held_trusted_forward()
            && (!self.accepts_external_input()
                || self.payee_refused_last()
                || crate::tx::handlers::settlement::signed_workspace_freeze(&self.replica, tx)
                    .is_some()
                || self.replica.state().delta(*token_id).is_none_or(|delta| {
                    *amount > delta.perspective(self.replica.owner_side()).out_capacity
                }))
    }

    /// Trusted payments that this hub may still take for the payee of this Account.
    /// Parity target: `heldForwardRoom` (same file).
    pub fn held_forward_room(&self) -> usize {
        let held = self
            .mempool
            .iter()
            .chain(self.pending.iter().flat_map(|pending| &pending.frame.txs))
            .filter(|tx| tx.is_held_trusted_forward())
            .count();
        crate::input::mempool::MAX_HELD_TRUSTED_PAYMENTS.saturating_sub(held)
    }

    pub(crate) const fn last_rollback_frame_hash(&self) -> Option<&[u8; 32]> {
        self.last_rollback_frame_hash.as_ref()
    }
}

/// Our own unacknowledged proposal as a checkpoint saves it: the frame and the
/// signature over it. The candidate state it commits to is not saved — it is
/// exactly what replaying the frame produces, so a restore rebuilds it and
/// checks that it still hashes to the frame the signature covers.
#[derive(Clone, Debug)]
pub struct PendingFrameSnapshot {
    pub frame: AccountFrame,
    pub state_hash: [u8; 32],
    pub hanko: Vec<u8>,
    /// The acknowledgement the message carrying this proposal also carried,
    /// if any. It decides whether the leaf calls the message a `frame` or a
    /// `ack_frame`, so it is saved with the proposal rather than rederived.
    pub bundled_ack: Option<OutboundAck>,
    /// The recovery proof the proposal travelled with, if it carried one.
    pub proposal_dispute: Option<DisputeDraft>,
}

/// Everything consensus owns for one account, in a form a database can hold.
///
/// Parity target: the replica fields `mempool`, `currentFrame`,
/// `currentHeight`, `pendingFrame`, `rollbackCount` and
/// `lastRollbackFrameHash` that core/storage/schema/account-field-tags.ts
/// persists alongside the state trees.
#[derive(Clone, Debug)]
pub struct ConsensusSnapshot {
    pub mempool: Vec<AccountTx>,
    pub current: Option<CommittedFrame>,
    pub pending: Option<PendingFrameSnapshot>,
    pub rollback_count: u64,
    pub last_rollback_frame_hash: Option<[u8; 32]>,
    /// The bilateral certificate for the committed frame. Losing it across a
    /// restart would prevent authenticated retries and dispute construction.
    pub counterparty_frame_hanko: Option<Vec<u8>>,
    /// The last acknowledgement this side sent. Restore keeps it until a
    /// proposal carries it so delivery remains exactly reproducible.
    pub last_outbound_ack: Option<OutboundAck>,
    /// The recovery proof the account stands behind, and the next nonce it
    /// will spend. A restore that dropped them would sign a proof for a state
    /// the counterparty never saw, at a nonce the jurisdiction already spent.
    pub dispute: Option<DisputeDraft>,
    pub next_proof_nonce: u64,
    /// The counterparty's proof as it last arrived.
    pub counterparty_dispute: Option<CounterpartyDispute>,
    /// Our historical certificate for `current`. While a proposal is pending,
    /// `pending.hanko` is the canonical `currentFrameHanko`; otherwise this is.
    pub local_committed_frame_hanko: Option<Vec<u8>>,
}

impl AccountConsensus {
    /// What a checkpoint writes for this account, beside its state trees.
    pub fn consensus_snapshot(&self) -> ConsensusSnapshot {
        ConsensusSnapshot {
            mempool: self.mempool.clone(),
            current: self.current.as_deref().cloned(),
            pending: self.pending.as_ref().map(|pending| PendingFrameSnapshot {
                frame: pending.frame.clone(),
                state_hash: pending.state_hash,
                hanko: pending.hanko.clone(),
                bundled_ack: pending.bundled_ack.clone(),
                proposal_dispute: pending.proposal_dispute.clone(),
            }),
            rollback_count: self.rollback_count,
            last_rollback_frame_hash: self.last_rollback_frame_hash,
            counterparty_frame_hanko: self.counterparty_frame_hanko.as_deref().map(<[u8]>::to_vec),
            last_outbound_ack: self.last_outbound_ack.clone(),
            dispute: self.dispute.clone(),
            next_proof_nonce: self.next_proof_nonce,
            counterparty_dispute: self.counterparty_dispute.clone(),
            local_committed_frame_hanko: self
                .local_committed_frame_hanko
                .as_deref()
                .map(<[u8]>::to_vec),
        }
    }

    /// Rebuild an account from a checkpoint: the committed replica as the
    /// database holds it, plus the consensus state around it.
    ///
    /// A pending frame is replayed rather than trusted. If the replay does not
    /// reproduce the state root and the frame hash the signature covers, the
    /// database and the frame disagree and the restore fails here rather than
    /// producing an account that would sign a fork.
    pub fn restore_from_checkpoint(
        replica: AccountReplica,
        snapshot: ConsensusSnapshot,
        swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
    ) -> Result<Self, StateError> {
        Self::restore_from_checkpoint_inner(replica, snapshot, swap_market, None)
    }

    /// Restore state whose live Account leaf was certified by its parent
    /// Entity checkpoint.
    ///
    /// `current` is historical bilateral evidence. A later certified J event
    /// may legitimately advance the live Account state (for example dispute
    /// finality) without rewriting that signed frame. The caller therefore
    /// supplies the exact parent-committed leaf; accepting the newer state
    /// without this binding would let an offline seed bypass the bilateral
    /// frame root.
    pub fn restore_from_certified_entity_checkpoint(
        replica: AccountReplica,
        snapshot: ConsensusSnapshot,
        swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
        certified_account_leaf: [u8; 32],
    ) -> Result<Self, StateError> {
        Self::restore_from_checkpoint_inner(
            replica,
            snapshot,
            swap_market,
            Some(certified_account_leaf),
        )
    }

    fn restore_from_checkpoint_inner(
        replica: AccountReplica,
        snapshot: ConsensusSnapshot,
        swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
        certified_account_leaf: Option<[u8; 32]>,
    ) -> Result<Self, StateError> {
        let ConsensusSnapshot {
            mempool,
            current,
            pending,
            rollback_count,
            last_rollback_frame_hash,
            counterparty_frame_hanko,
            last_outbound_ack,
            dispute,
            next_proof_nonce,
            counterparty_dispute,
            local_committed_frame_hanko,
        } = snapshot;
        // Exact checkpoints are installed only after parent Entity
        // certification. An unsigned draft in an outbound message is corrupt,
        // not something restore may silently re-sign. Only the Hanko of a
        // refusal is not in the Account: it left in the refusal itself.
        for draft in dispute
            .iter()
            .filter(|draft| draft.hanko.is_some())
            .chain(
                last_outbound_ack
                    .iter()
                    .filter_map(|ack| ack.dispute.as_ref()),
            )
            .chain(
                pending
                    .iter()
                    .filter_map(|pending| pending.proposal_dispute.as_ref()),
            )
            .chain(pending.iter().filter_map(|pending| {
                pending
                    .bundled_ack
                    .as_ref()
                    .and_then(|ack| ack.dispute.as_ref())
            }))
        {
            let hanko = draft.hanko.as_deref().ok_or_else(|| {
                StateError::CheckpointRestore("LOCAL_DISPUTE_HANKO_MISSING".to_string())
            })?;
            crate::consensus::signing::verify_saved_hanko(
                hanko,
                &draft.hash,
                replica.owner().as_bytes(),
            )
            .map_err(|error| {
                StateError::CheckpointRestore(format!("LOCAL_DISPUTE_HANKO_INVALID:{error}"))
            })?;
        }
        if let Some(ack) = last_outbound_ack.as_ref() {
            verify_restored_outbound_ack(&replica, ack)?;
        }
        if let Some(ack) = pending
            .as_ref()
            .and_then(|pending| pending.bundled_ack.as_ref())
        {
            verify_restored_outbound_ack(&replica, ack)?;
        }
        match (
            &current,
            &counterparty_frame_hanko,
            &local_committed_frame_hanko,
        ) {
            (None, Some(_), _) | (None, _, Some(_)) => {
                return Err(StateError::CheckpointRestore(
                    "ORPHAN_COMMITTED_FRAME_HANKO".to_string(),
                ));
            }
            (Some(_), None, _) | (Some(_), _, None) => {
                return Err(StateError::CheckpointRestore(
                    "CURRENT_FRAME_CERTIFICATE_MISSING".to_string(),
                ));
            }
            _ => {}
        }
        if let Some(committed) = &current {
            if committed.frame.hash()? != committed.state_hash {
                return Err(StateError::CheckpointRestore(
                    "CURRENT_FRAME_HASH_MISMATCH".to_string(),
                ));
            }
            let restored_state_root = replica.state().payment_profile_account_state_root()?;
            if certified_account_leaf.is_none()
                && committed.frame.account_state_root != restored_state_root
            {
                return Err(StateError::CheckpointRestore(format!(
                    "CURRENT_STATE_ROOT_MISMATCH:expected={}:actual={}:deltas={}:locks={}:lending={}:swaps={}:policies={}:requested={}:requestedFees={}:pulls={}:jNonce={}:lastFinalizedJHeight={}",
                    hex_of(&committed.frame.account_state_root),
                    hex_of(&restored_state_root),
                    hex_of(&replica.state().deltas_root()),
                    hex_of(&replica.state().htlc_locks_root()),
                    hex_of(&replica.state().lending_intents_root().unwrap_or([0; 32])),
                    hex_of(&replica.state().swap_offers_root()),
                    hex_of(&replica.state().rebalance_fee_policies_root()),
                    hex_of(&replica.state().requested_rebalance_root()),
                    hex_of(&replica.state().requested_rebalance_fee_state_root()),
                    hex_of(&replica.state().carried().pulls_root),
                    replica.state().j_nonce(),
                    replica.state().last_finalized_j_height(),
                )));
            }
        }
        assert_mempool_within_limit(
            mempool.len(),
            pending
                .as_ref()
                .map_or(0, |pending| pending.frame.txs.len()),
            "accountConsensus:checkpointRestore",
        )?;
        let mut account = Self {
            creditor: None,
            replica,
            mempool,
            pending: None,
            current: current.map(Arc::new),
            rollback_count,
            last_rollback_frame_hash,
            counterparty_frame_hanko_digest: counterparty_frame_hanko
                .as_deref()
                .map(hanko_leaf_digest),
            counterparty_frame_hanko: counterparty_frame_hanko.map(Arc::from),
            last_outbound_ack,
            dispute,
            next_proof_nonce,
            counterparty_dispute_hash: None,
            counterparty_dispute_hanko_digest: None,
            counterparty_dispute: None,
            local_committed_frame_hanko: local_committed_frame_hanko.map(Arc::from),
            local_board_authority: None,
        };
        if let Some(dispute) = counterparty_dispute {
            account.store_counterparty_dispute(dispute);
        }
        if let Some(pending) = pending {
            let expected_height = account.current_height() + 1;
            if pending.frame.height != expected_height {
                return Err(StateError::CheckpointRestore(format!(
                    "PENDING_HEIGHT:{}:{expected_height}",
                    pending.frame.height
                )));
            }
            if pending.frame.prev_frame_hash != account.prev_frame_hash() {
                return Err(StateError::CheckpointRestore(format!(
                    "PENDING_PREV_FRAME_HASH:{}",
                    pending.frame.prev_frame_hash
                )));
            }
            // The replay reproduces the effects too, so a restart does not lose
            // what the pending frame will release when it is acked.
            let settlement = account
                .settlement_execution_context(None)
                .before_own_proposal(&pending.frame.txs);
            let PendingReplay {
                candidate,
                outputs_by_tx,
                consensus_effects,
            } = replay_pending(&account.replica, &pending, swap_market, settlement)?;
            account.pending = Some(PendingFrame {
                frame: pending.frame,
                state_hash: pending.state_hash,
                hanko: pending.hanko,
                candidate,
                outputs_by_tx: Arc::new(outputs_by_tx),
                consensus_effects,
                bundled_ack: pending.bundled_ack,
                proposal_dispute: pending.proposal_dispute,
            });
        }
        if let Some(expected_leaf) = certified_account_leaf {
            let actual_leaf = account.entity_account_leaf()?;
            if actual_leaf != expected_leaf {
                return Err(StateError::CheckpointRestore(format!(
                    "CERTIFIED_ACCOUNT_LEAF_MISMATCH:expected={}:actual={}",
                    hex_of(&expected_leaf),
                    hex_of(&actual_leaf),
                )));
            }
        }
        Ok(account)
    }
}

/// Raw ACK Hanko bytes stay outside the compact Entity leaf, so exact restore
/// authenticates them independently. Otherwise a storage bit flip could keep
/// every root unchanged yet leave the node unable to retry its historical ACK.
fn verify_restored_outbound_ack(
    replica: &AccountReplica,
    ack: &OutboundAck,
) -> Result<(), StateError> {
    crate::consensus::signing::verify_saved_hanko(
        &ack.frame_hanko,
        &ack.frame_hash,
        replica.owner().as_bytes(),
    )
}

/// Replay a saved proposal against the committed replica and prove it is the
/// same frame: same transactions applied, same account state root, same hash.
struct PendingReplay {
    candidate: AccountReplica,
    outputs_by_tx: Vec<Vec<crate::AccountOutput>>,
    consensus_effects: Vec<AccountConsensusEffect>,
}

fn replay_pending(
    replica: &AccountReplica,
    pending: &PendingFrameSnapshot,
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
    settlement: crate::SettlementExecutionContext,
) -> Result<PendingReplay, StateError> {
    let context = crate::AccountExecutionContext::with_market(
        pending.frame.timestamp,
        pending.frame.timestamp,
        pending.frame.j_height,
        pending.frame.height.saturating_sub(1),
        pending.frame.j_height,
        std::sync::Arc::clone(swap_market),
    )
    .with_settlement(settlement);
    let proposer = replica.owner_side();
    // We signed the proposal while the Account was active. A dispute preparation came later and
    // closes only new work.
    let mut active = replica.clone();
    active.forget_envelope_field("status");
    let WindowExecution {
        mut candidate,
        applied,
        outputs_by_tx,
        consensus_effects,
        ..
    } = execute_window(
        &active,
        proposer,
        pending.frame.txs.clone(),
        &context,
        true,
        None,
        false,
    )?;
    if applied.len() != pending.frame.txs.len() {
        return Err(StateError::CheckpointRestore(format!(
            "PENDING_TX_REJECTED:{}:{}",
            applied.len(),
            pending.frame.txs.len()
        )));
    }
    let account_state_root = candidate.refresh_account_state_root()?;
    if account_state_root != pending.frame.account_state_root {
        return Err(StateError::CheckpointRestore(
            "PENDING_STATE_ROOT_MISMATCH".to_string(),
        ));
    }
    if pending.frame.hash()? != pending.state_hash {
        return Err(StateError::CheckpointRestore(
            "PENDING_FRAME_HASH_MISMATCH".to_string(),
        ));
    }
    Ok(PendingReplay {
        candidate,
        outputs_by_tx,
        consensus_effects,
    })
}

impl AccountConsensus {
    /// The Entity's account leaf for this replica. Local queue, pending-frame,
    /// ACK and rollback coordination remain in the checkpoint snapshot but do
    /// not change the parent root.
    ///
    /// Parity target: `projectAccountConsensusState`
    /// (core/entity/consensus/state-root.ts). The engine owns the chain head;
    /// fields it does not model yet stay carried on the replica's envelope.
    pub fn entity_account_leaf(&self) -> Result<[u8; 32], StateError> {
        let account_state_root = self.replica.state().payment_profile_account_state_root()?;
        let envelope = self.projected_envelope(false)?;
        envelope
            .entity_account_leaf(&account_state_root)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    /// The exact fields this account commits in the Entity's leaf. Read back
    /// by a runtime that found the leaf disagreeing and needs the field.
    pub fn projected_leaf_fields(&self) -> Result<Vec<(String, CanonicalValue)>, StateError> {
        Ok(self.projected_envelope(false)?.fields().to_vec())
    }

    /// Exact shell stored beside a checkpoint. The raw replica envelope is
    /// only the seed/carried subset; local queue, retry and rollback fields
    /// must be projected from live consensus so restart resumes exact bytes.
    pub fn checkpoint_envelope(&self) -> Result<AccountEnvelope, StateError> {
        self.projected_envelope(true)
    }

    fn projected_envelope(
        &self,
        include_recovery_coordination: bool,
    ) -> Result<AccountEnvelope, StateError> {
        let mempool = if include_recovery_coordination {
            self.mempool
                .iter()
                .map(canonical_tx_value)
                .collect::<Result<Vec<_>, _>>()?
        } else {
            Vec::new()
        };
        let mut fields: Vec<(String, CanonicalValue)> = self
            .replica
            .envelope()
            .fields()
            .iter()
            .filter(|(name, _)| !DERIVED_CONSENSUS_FIELDS.contains(&name.as_str()))
            .cloned()
            .collect();
        fields.push(("currentHeight".to_string(), number(self.current_height())?));
        // The TypeScript AccountReplica always has an H=0 currentFrame whose
        // stateHash is the empty string. Absence here would make a freshly
        // created Rust Account occupy a different Entity leaf before its first
        // proposal, even though both sides agree that no signed frame exists.
        fields.push((
            "currentFrameHash".to_string(),
            CanonicalValue::String(
                self.current
                    .as_ref()
                    .map_or_else(String::new, |current| hex_prefixed(&current.state_hash)),
            ),
        ));
        if include_recovery_coordination {
            fields.push(("rollbackCount".to_string(), number(self.rollback_count)?));
            if let Some(pending) = &self.pending {
                fields.push((
                    "pendingFrameHash".to_string(),
                    CanonicalValue::String(hex_prefixed(&pending.state_hash)),
                ));
                fields.push((
                    "pendingAccountInput".to_string(),
                    self.outbound_proposal_binding(pending)?,
                ));
            }
            if let Some(hash) = &self.last_rollback_frame_hash {
                fields.push((
                    "lastRollbackFrameHash".to_string(),
                    CanonicalValue::String(hex_prefixed(hash)),
                ));
            }
            if let Some(ack) = &self.last_outbound_ack {
                fields.push((
                    "lastOutboundAckFrame".to_string(),
                    CanonicalValue::Object(vec![
                        ("height".to_string(), number(ack.height)?),
                        (
                            "counterpartyEntityId".to_string(),
                            CanonicalValue::String(self.replica.counterparty().to_string()),
                        ),
                        ("response".to_string(), self.ack_binding(ack)?),
                    ]),
                ));
            }
        }
        if let Some(draft) = &self.dispute {
            fields.push((
                "currentDisputeHash".to_string(),
                CanonicalValue::String(hex_prefixed(&draft.hash)),
            ));
            fields.push((
                "currentDisputeProofBodyHash".to_string(),
                CanonicalValue::String(hex_prefixed(&draft.proof_body_hash)),
            ));
            fields.push(("currentDisputeProofNonce".to_string(), number(draft.nonce)?));
            fields.push((
                "currentDisputeProofProposerIsLeft".to_string(),
                CanonicalValue::Bool(draft.proposer_is_left),
            ));
        }
        fields.push((
            "proofHeader".to_string(),
            CanonicalValue::Object(vec![
                (
                    "fromEntity".to_string(),
                    CanonicalValue::String(self.replica.owner().to_string()),
                ),
                (
                    "toEntity".to_string(),
                    CanonicalValue::String(self.replica.counterparty().to_string()),
                ),
                ("nextProofNonce".to_string(), number(self.next_proof_nonce)?),
            ]),
        ));
        if let (Some(dispute), Some(hash)) =
            (&self.counterparty_dispute, &self.counterparty_dispute_hash)
        {
            fields.push((
                "counterpartyDisputeHash".to_string(),
                CanonicalValue::String(hex_prefixed(hash)),
            ));
            fields.push((
                "counterpartyDisputeProofBodyHash".to_string(),
                CanonicalValue::String(hex_prefixed(&dispute.proof_body_hash)),
            ));
            fields.push((
                "counterpartyDisputeProofNonce".to_string(),
                number(dispute.nonce)?,
            ));
            fields.push((
                "counterpartyDisputeProofProposerIsLeft".to_string(),
                CanonicalValue::Bool(dispute.proposer_is_left),
            ));
        }
        if let Some(digest) = &self.counterparty_dispute_hanko_digest {
            fields.push((
                "counterpartyDisputeProofHanko".to_string(),
                CanonicalValue::String(digest.clone()),
            ));
        }
        if let Some(digest) = &self.counterparty_frame_hanko_digest {
            // The leaf commits the Hanko's digest, not its ~1.4 KB of hex.
            //
            // Parity target: `hankoLeafDigest` over `ACCOUNT_LEAF_HANKO_FIELDS`
            // (core/entity/consensus/state-root.ts): the digest is taken over
            // the UTF-8 of the `0x`-prefixed string, which is how TypeScript
            // holds a Hanko.
            fields.push((
                "counterpartyFrameHanko".to_string(),
                CanonicalValue::String(digest.clone()),
            ));
        }
        // Parity target: `counterpartySettlementHankos`
        // (core/account/settlement/witness-projection.ts). The peer's exact
        // settlement witnesses, selected by its proposer, are deterministic
        // input evidence and enter the Entity leaf as their raw hex; our own
        // independently assembled subset stays shadow. Empty strings count as
        // absent exactly like the TypeScript truthiness check.
        if let Some(CanonicalValue::Object(workspace)) = self.replica.state().settlement_workspace()
        {
            let local_is_left = self.replica.owner_side() == crate::state::identity::Side::Left;
            let peer_key = if local_is_left {
                "rightHanko"
            } else {
                "leftHanko"
            };
            let peer_hanko = |object: &[(String, CanonicalValue)]| {
                object.iter().find_map(|(name, value)| match value {
                    CanonicalValue::String(text) if name == peer_key && !text.is_empty() => {
                        Some(text.clone())
                    }
                    _ => None,
                })
            };
            let settlement_hanko = peer_hanko(workspace);
            let post_proof_hanko = workspace.iter().find_map(|(name, value)| match value {
                CanonicalValue::Object(proof) if name == "postSettlementDisputeProof" => {
                    peer_hanko(proof)
                }
                _ => None,
            });
            if settlement_hanko.is_some() || post_proof_hanko.is_some() {
                let mut hankos = Vec::with_capacity(2);
                if let Some(hanko) = settlement_hanko {
                    hankos.push(("settlementHanko".to_string(), CanonicalValue::String(hanko)));
                }
                if let Some(hanko) = post_proof_hanko {
                    hankos.push(("postProofHanko".to_string(), CanonicalValue::String(hanko)));
                }
                fields.push((
                    "counterpartySettlementHankos".to_string(),
                    CanonicalValue::Object(hankos),
                ));
            }
        }
        self.replica
            .envelope()
            .reproject(fields, mempool)
            .map_err(|error| StateError::Envelope(error.to_string()))
    }

    /// Compact proposal material retained only by the recovery envelope.
    fn outbound_proposal_binding(
        &self,
        pending: &PendingFrame,
    ) -> Result<CanonicalValue, StateError> {
        let mut fields = vec![
            (
                "kind".to_string(),
                CanonicalValue::String(
                    if pending.bundled_ack.is_some() {
                        "ack_frame"
                    } else {
                        "frame"
                    }
                    .to_string(),
                ),
            ),
            (
                "fromEntityId".to_string(),
                CanonicalValue::String(self.replica.owner().to_string()),
            ),
            (
                "toEntityId".to_string(),
                CanonicalValue::String(self.replica.counterparty().to_string()),
            ),
            ("proposal".to_string(), {
                let mut proposal = vec![
                    ("height".to_string(), number(pending.frame.height)?),
                    (
                        "frameHash".to_string(),
                        CanonicalValue::String(hex_prefixed(&pending.state_hash)),
                    ),
                ];
                if let Some(draft) = &pending.proposal_dispute {
                    proposal.push(("disputeHanko".to_string(), dispute_binding(draft)?));
                }
                CanonicalValue::Object(proposal)
            }),
        ];
        if let Some(ack) = &pending.bundled_ack {
            fields.push(("ack".to_string(), ack_fields(ack)?));
        }
        Ok(CanonicalValue::Object(fields))
    }

    /// Compact ACK material retained only by the recovery envelope.
    fn ack_binding(&self, ack: &OutboundAck) -> Result<CanonicalValue, StateError> {
        Ok(CanonicalValue::Object(vec![
            (
                "kind".to_string(),
                CanonicalValue::String("ack".to_string()),
            ),
            (
                "fromEntityId".to_string(),
                CanonicalValue::String(self.replica.owner().to_string()),
            ),
            (
                "toEntityId".to_string(),
                CanonicalValue::String(self.replica.counterparty().to_string()),
            ),
            ("ack".to_string(), ack_fields(ack)?),
        ]))
    }
}

fn dispute_binding(draft: &DisputeDraft) -> Result<CanonicalValue, StateError> {
    Ok(CanonicalValue::Object(vec![
        (
            "hash".to_string(),
            CanonicalValue::String(hex_prefixed(&draft.hash)),
        ),
        (
            "proofBodyHash".to_string(),
            CanonicalValue::String(hex_prefixed(&draft.proof_body_hash)),
        ),
        ("proofNonce".to_string(), number(draft.nonce)?),
        (
            "proposerIsLeft".to_string(),
            CanonicalValue::Bool(draft.proposer_is_left),
        ),
    ]))
}

fn ack_fields(ack: &OutboundAck) -> Result<CanonicalValue, StateError> {
    let mut fields = vec![
        ("height".to_string(), number(ack.height)?),
        (
            "frameHash".to_string(),
            CanonicalValue::String(hex_prefixed(&ack.frame_hash)),
        ),
    ];
    if let Some(draft) = &ack.dispute {
        fields.push(("disputeHanko".to_string(), dispute_binding(draft)?));
    }
    Ok(CanonicalValue::Object(fields))
}

impl std::fmt::Debug for AccountConsensus {
    /// A summary: the replica behind it is the state, not something a log
    /// line should carry.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AccountConsensus")
            .field("owner", &self.replica.owner().to_string())
            .field("currentHeight", &self.current_height())
            .field("mempool", &self.mempool.len())
            .field(
                "pending",
                &self.pending.as_ref().map(|frame| frame.frame.height),
            )
            .field("rollbackCount", &self.rollback_count)
            .finish()
    }
}

/// Fields the engine owns or intentionally excludes from the Entity leaf. A
/// carried copy must never override live consensus or reintroduce transient
/// coordination into the committed projection.
const DERIVED_CONSENSUS_FIELDS: [&str; 19] = [
    "counterpartySettlementHankos",
    "counterpartyDisputeHash",
    "counterpartyDisputeProofBodyHash",
    "counterpartyDisputeProofNonce",
    "counterpartyDisputeProofProposerIsLeft",
    "counterpartyDisputeProofHanko",
    "pendingAccountInput",
    "lastOutboundAckFrame",
    "proofHeader",
    "currentDisputeHash",
    "currentDisputeProofBodyHash",
    "currentDisputeProofNonce",
    "currentDisputeProofProposerIsLeft",
    "counterpartyFrameHanko",
    "currentHeight",
    "rollbackCount",
    "currentFrameHash",
    "pendingFrameHash",
    "lastRollbackFrameHash",
];

/// `0x` + sha256 of the Hanko's own `0x`-prefixed hex text, which is the
/// exact preimage `computeIntegrityDigest` hashes on the TypeScript side.
fn hanko_leaf_digest(hanko: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let text = format!("0x{}", hex_of(hanko));
    let digest: [u8; 32] = Sha256::digest(text.as_bytes()).into();
    hex_prefixed(&digest)
}

fn hex_prefixed(bytes: &[u8; 32]) -> String {
    format!("0x{}", hex_of(bytes))
}

fn hex_of(bytes: &[u8]) -> String {
    // Nibble table, not `write!`: the formatter machinery showed up in the
    // engine profile, and every frame formats its predecessor's hash.
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = Vec::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(DIGITS[usize::from(byte >> 4)]);
        output.push(DIGITS[usize::from(byte & 0x0f)]);
    }
    // Every byte written is an ASCII hex digit.
    String::from_utf8(output).unwrap_or_default()
}

#[cfg(test)]
mod proof_effect_tests {
    use super::*;
    use crate::{
        AccountDisputeConfig, AccountDomain, AccountIdentity, AccountState, DepositoryAddress,
        EntityId, WatchSeed,
    };

    #[test]
    fn speculative_settlement_effects_do_not_publish_proofs_before_commit() {
        let left = EntityId::parse(&format!("0x{}", "11".repeat(32))).unwrap();
        let right = EntityId::parse(&format!("0x{}", "22".repeat(32))).unwrap();
        let identity = AccountIdentity::new(
            AccountDomain::new(
                31337,
                DepositoryAddress::parse(&format!("0x{}", "33".repeat(20))).unwrap(),
            )
            .unwrap(),
            left.clone(),
            right,
            WatchSeed::parse(&format!("0x{}", "44".repeat(32))).unwrap(),
        )
        .unwrap();
        let state = AccountState::new(identity, AccountDisputeConfig::new(10, 10).unwrap(), vec![])
            .unwrap();
        let mut account = AccountConsensus::new(AccountReplica::new(left, state).unwrap());
        let effect = AccountConsensusEffect::ActivatePostSettlementProof {
            local: DisputeDraft {
                hanko: Some(vec![1]),
                hash: [1; 32],
                nonce: 6,
                proof_body_hash: [2; 32],
                proposer_is_left: true,
            },
            counterparty: Box::new(CounterpartyDispute {
                hanko: Some(vec![3]),
                hash: [3; 32],
                nonce: 6,
                proof_body_hash: [2; 32],
                proposer_is_left: false,
            }),
            next_proof_nonce: 7,
        };
        let effects = [effect.clone()];
        let before = account.checkpoint_envelope().unwrap();
        let preview = account.preview_consensus_effects(&effects).unwrap();
        assert_eq!(preview.next_proof_nonce, 7);
        assert_eq!(preview.counterparty.unwrap().nonce, 6);
        assert!(account.dispute.is_none());
        assert!(account.counterparty_dispute.is_none());
        assert_eq!(account.next_proof_nonce, 1);
        assert_eq!(account.checkpoint_envelope().unwrap(), before);
        account.apply_consensus_effects(&effects).unwrap();
        assert_eq!(account.next_proof_nonce, 7);
        assert_eq!(account.counterparty_dispute().unwrap().nonce, 6);
        let committed = account.checkpoint_envelope().unwrap();
        let mut forged = effect;
        let AccountConsensusEffect::ActivatePostSettlementProof {
            local,
            counterparty,
            ..
        } = &mut forged
        else {
            unreachable!()
        };
        local.nonce = 8;
        counterparty.hash[0] ^= 1;
        assert!(
            account
                .apply_consensus_effects(&[forged])
                .unwrap_err()
                .to_string()
                .contains("COUNTERPARTY_PROOF_EQUIVOCATION")
        );
        assert_eq!(
            account.checkpoint_envelope().unwrap(),
            committed,
            "an invalid peer proof cannot partially install the local proof"
        );
    }
}
