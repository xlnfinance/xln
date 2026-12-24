//! Building, executing and signing our own account frame.
//!
//! Parity target: core/account/consensus/proposal/{propose,frame,transactions}.ts.
//! A caller may use the whole mempool or one exact selected sub-multiset. A
//! transaction that its own handler rejects is dropped from the frame rather
//! than failing the proposal, and the frame commits the candidate state the
//! surviving transactions produced.

use std::sync::Arc;

use crate::consensus::frame::hash::AccountFrame;
use crate::consensus::incoming::apply::EndedOpening;
use crate::consensus::incoming::deadline::{is_clock_refusable, is_opening_lock};
use crate::consensus::replica::{AccountConsensus, PendingFrame};
use crate::consensus::signing::SigningIdentity;
use crate::cross_j_route::{OpeningRefusal, text};
use crate::error::StateError;
use crate::input::mempool::ACCOUNT_MEMPOOL_SIZE;
use crate::tx::apply::apply_to_candidate;
use crate::tx::apply_types::{AccountConsensusEffect, MutationDecision};
use crate::{
    AccountExecutionContext, AccountOutput, AccountRejection, AccountReplica, AccountTx, Side,
};

/// One transaction the proposer could not include, with the reason its own
/// handler gave. The runtime reports these to the payer; they are not frame
/// failures.
#[derive(Clone, Debug)]
pub struct DroppedTx {
    pub index: usize,
    pub tx: AccountTx,
    pub rejection: AccountRejection,
    /// What became of it: back on the queue, or gone.
    pub disposition: Disposition,
}

impl DroppedTx {
    fn new(index: usize, tx: AccountTx, rejection: AccountRejection) -> Self {
        let disposition = if is_retryable(&tx, &rejection) {
            Disposition::Deferred
        } else {
            Disposition::Removed
        };
        Self {
            index,
            tx,
            rejection,
            disposition,
        }
    }

    /// The order that this lock will never open, and why.
    pub fn ended_opening(&self) -> Option<EndedOpening> {
        let reason = opening_end(&self.tx, &self.rejection)?;
        Some((self.tx.cross_j_order_id()?.to_string(), reason))
    }
}

/// Parity target: `ACCOUNT_TX_FAILURE_DISPOSITIONS`
/// (core/account/consensus/proposal/transactions.ts).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Disposition {
    /// Requeued for the next frame — the rejection was a "not yet".
    Deferred,
    /// Dropped from the queue: the rejection was about the transaction.
    Removed,
}

/// Why this queued lock can open its order no more, or `None`. Its user waits for one answer, so a
/// lock without room is not kept for later. Only a settlement on its way makes it wait.
fn opening_end(tx: &AccountTx, rejection: &AccountRejection) -> Option<OpeningRefusal> {
    if !is_opening_lock(tx) {
        return None;
    }
    match rejection {
        AccountRejection::CrossJOpeningLate => Some(OpeningRefusal::TooLate),
        AccountRejection::Validation(_)
        | AccountRejection::SettlementSignedAccountFrozen { .. } => None,
        _ => Some(OpeningRefusal::without_room(tx.cross_j_leg())),
    }
}

/// Whether a rejected transaction goes back on the queue or is dropped.
///
/// Parity target: `proposalFailureDisposition`
/// (core/account/consensus/proposal/transactions.ts): a capacity rejection or
/// the signed-settlement freeze is a "not yet", so the transaction is deferred
/// to the next frame rather than deleted. Everything else is a decision about
/// the transaction itself.
fn is_retryable(tx: &AccountTx, rejection: &AccountRejection) -> bool {
    // The hub owes this money already, whatever keeps the payment back now.
    if tx.is_held_trusted_forward() {
        return true;
    }
    match rejection {
        AccountRejection::HtlcLockCapacity { .. }
        | AccountRejection::JClaimSkipsSettlement { .. }
        // The Entity discards this Hanko and signs a fresh one at the new nonce.
        | AccountRejection::SettlementHankoNonce {
            account_basis: true,
            ..
        } => true,
        // Stale unsigned workspace upserts/clears can never apply once the
        // workspace is signed; keeping them deferred deadlocks counter-Hanko.
        AccountRejection::SettlementSignedAccountFrozen { .. } => {
            !matches!(tx, AccountTx::SettleTransition { .. })
        }
        // The peer can spend or revoke the capacity a queued fill was admitted
        // on. The fill waits for it to return.
        AccountRejection::ExposureCapacity { .. } => matches!(tx, AccountTx::SwapResolve { .. }),
        AccountRejection::CreditPolicyDeferred { .. } => !is_opening_lock(tx),
        _ => false,
    }
}

/// Transactions whose rejection is a fault of the machine that queued them,
/// not of the payer.
///
/// Parity target: `throwCriticalProposalFailure` (same file). A rejected
/// `swap_resolve` comes from the deterministic matcher: dropping it would
/// commit a matched book while discarding its bilateral settlement, which
/// diverges the two sides permanently. The cross-J legs and every settlement
/// step except a user-authored upsert are paired the same way. Fail the
/// proposal instead.
fn critical_kind(tx: &AccountTx, rejection: &AccountRejection) -> Option<&'static str> {
    // The peer chooses when its ACK arrives and what it spends meanwhile, so an honest lock can come
    // up without room or too late. That ends its order, not the Runtime.
    if opening_end(tx, rejection).is_some() {
        return None;
    }
    let critical = match tx {
        AccountTx::SwapResolve { .. }
        | AccountTx::CrossPullLock { .. }
        | AccountTx::CrossPullClose { .. } => true,
        AccountTx::SettleTransition { data } => {
            !matches!(text(data, "kind"), Some("upsert" | "clear"))
        }
        _ => false,
    };
    critical.then(|| tx.wire_name())
}

/// A frame this side built, signed, and is waiting to have acknowledged.
///
/// The frame's own effects stay with the pending frame until the peer acks it.
/// The shared per-tx rows below exist for the TS Account-cutover wire response;
/// resident Entity execution does not release them before acknowledgement.
#[derive(Debug)]
pub struct ProposedFrame {
    pub frame: AccountFrame,
    pub state_hash: [u8; 32],
    /// Raw signature created together with `hanko`. The parent Entity reuses
    /// these exact bytes in its manifest instead of signing the same Account
    /// digest a second time on the coordinator thread.
    pub signature: [u8; 65],
    pub hanko: Vec<u8>,
    /// Dispute witness authored on the same resident Account worker. The
    /// Entity manifest consumes these bytes after the worker result returns.
    pub dispute_signature: Option<[u8; 65]>,
    pub dispute_hanko: Option<Vec<u8>>,
    pub dropped: Vec<DroppedTx>,
    /// The recovery proof this proposal travels with, when it carries one.
    pub dispute: Option<crate::consensus::replica::DisputeDraft>,
    pub events: Vec<String>,
    /// Sole exact effect representation in `frame.txs` order. The old flat
    /// mirror is derived only while encoding the TS process boundary.
    pub outputs_by_tx: Arc<Vec<Vec<AccountOutput>>>,
    /// The acknowledgement this proposal carries, when it carries one. The
    /// publisher sends `ack_frame` rather than `frame` in that case, and must
    /// be told so by the verdict.
    pub bundled_ack: Option<crate::consensus::replica::OutboundAck>,
}

#[derive(Debug)]
pub enum ProposalOutcome {
    /// Nothing to propose: an empty queue, a frame already in flight, or a
    /// window where every transaction was rejected.
    Idle {
        dropped: Vec<DroppedTx>,
    },
    Proposed(Box<ProposedFrame>),
}

/// Which local Account transactions form the next proposal window.
///
/// Selection is an execution choice only: it never creates transactions and
/// it never reorders the live mempool. A caller that needs to wait simply does
/// not invoke the proposer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountProposalSelection {
    WholeMempool,
    Selected(Vec<AccountTx>),
}

enum PreparedSelection {
    WholeMempool(Vec<AccountTx>),
    Selected(Vec<AccountTx>),
}

impl PreparedSelection {
    fn into_window(self) -> Vec<AccountTx> {
        match self {
            Self::WholeMempool(window) | Self::Selected(window) => window,
        }
    }

    const fn preserves_mempool(&self) -> bool {
        matches!(self, Self::Selected(_))
    }
}

fn prepare_selection(
    account: &mut AccountConsensus,
    selection: AccountProposalSelection,
) -> Result<PreparedSelection, StateError> {
    let AccountProposalSelection::Selected(selected) = selection else {
        return Ok(PreparedSelection::WholeMempool(account.take_mempool()));
    };
    if selected.is_empty() {
        return Err(StateError::EmptyProposalSelection);
    }
    if selected.len() > ACCOUNT_MEMPOOL_SIZE {
        return Err(StateError::ProposalSelectionLimitExceeded {
            actual: selected.len(),
            maximum: ACCOUNT_MEMPOOL_SIZE,
        });
    }
    let mut available = account.mempool().to_vec();
    for (index, tx) in selected.iter().enumerate() {
        let Some(found) = available.iter().position(|queued| queued == tx) else {
            return Err(StateError::ProposalSelectionNotInMempool { index });
        };
        available.remove(found);
    }
    Ok(PreparedSelection::Selected(selected))
}

/// Execute a window against a candidate, keeping the transactions that apply.
pub(crate) struct WindowExecution {
    pub candidate: AccountReplica,
    pub applied: Vec<AccountTx>,
    pub outputs_by_tx: Vec<Vec<AccountOutput>>,
    /// What each applied transaction said it did, in transaction order. The
    /// Entity frame commits these strings, so they are part of the transition,
    /// not a log: a cutover that dropped them would sign a different frame.
    pub events: Vec<String>,
    pub consensus_effects: Vec<AccountConsensusEffect>,
    pub dropped: Vec<DroppedTx>,
    /// The rest of our own window behind the first change of kind.
    pub unreached: Vec<AccountTx>,
}

fn can_grow_proposer_debt_risk(tx: &AccountTx) -> bool {
    matches!(
        tx,
        AccountTx::DirectPayment { .. }
            | AccountTx::HtlcLock(_)
            | AccountTx::SwapOffer { .. }
            | AccountTx::CrossPullLock { .. }
            | AccountTx::LendingFund { .. }
            | AccountTx::LendingDisburse { .. }
            | AccountTx::LendingClosePayout { .. }
    ) || matches!(
        tx,
        AccountTx::SettleTransition { data }
            if crate::cross_j_route::text(data, "kind") == Some("upsert")
    )
}

pub(crate) fn execute_window(
    base: &AccountReplica,
    proposer: Side,
    window: Vec<AccountTx>,
    context: &AccountExecutionContext,
    stop_on_rejection: bool,
    creditor: Option<&crate::credit_policy::CreditorContext>,
    hold_forwards: bool,
) -> Result<WindowExecution, StateError> {
    let mut candidate = base.clone();
    let mut applied = Vec::with_capacity(window.len());
    let mut outputs_by_tx = Vec::with_capacity(window.len());
    let mut events = Vec::new();
    let mut consensus_effects = Vec::new();
    let mut dropped = Vec::new();
    let mut unreached = Vec::new();
    for (index, admitted_tx) in window.into_iter().enumerate() {
        // Enforce pairwise frame isolation across every already-accepted tx so a
        // neutral prefix never lets settlement Hanko mix with debt growth.
        // A lock shares its frame with locks only, because the other half must carry the same orders.
        // Counterexample: in [close of A, lock of B] the close gives B its room back, and both Accounts
        // then wait for a half that the sibling never sent.
        let other_kind = applied.iter().any(|accepted| {
            is_opening_lock(accepted) != is_opening_lock(&admitted_tx)
                || is_clock_refusable(accepted) != is_clock_refusable(&admitted_tx)
                || (crate::tx::handlers::settlement::is_settlement_hanko(accepted)
                    && can_grow_proposer_debt_risk(&admitted_tx))
                || (can_grow_proposer_debt_risk(accepted)
                    && crate::tx::handlers::settlement::is_settlement_hanko(&admitted_tx))
                || accepted.is_trusted_payer_leg()
                || admitted_tx.is_trusted_payer_leg()
        });
        if !unreached.is_empty() || (!stop_on_rejection && other_kind) {
            unreached.push(admitted_tx);
            continue;
        }
        let tx = admitted_tx;
        if hold_forwards && tx.is_held_trusted_forward() {
            let rejection = AccountRejection::CreditPolicyDeferred {
                message: "TRUSTED_FORWARD_WAITS_FOR_PAYEE".to_string(),
            };
            dropped.push(DroppedTx::new(index, tx, rejection));
            continue;
        }
        // Incoming signed frames are atomic: one rejected tx rejects the whole
        // frame, so no per-tx rollback copy is observable or useful. Locally
        // authored windows still need a trial copy because one rejected tx is
        // removed/deferred while later txs continue against the prior state.
        let mut trial = (!stop_on_rejection).then(|| candidate.clone());
        let target = trial.as_mut().unwrap_or(&mut candidate);
        let decision = apply_to_candidate(target, proposer, &tx, Some(context))
            .map_err(|error| StateError::TransitionFailed(error.to_string()))?;
        match decision {
            MutationDecision::Applied {
                events: tx_events,
                outputs: tx_outputs,
                consensus_effects: tx_effects,
            } => {
                if let Some(committed) = trial {
                    if let Some(policy) = creditor {
                        let message = match policy.transition_error(&candidate, &committed)? {
                            Some(msg) => Some(msg),
                            None => policy.transition_error(base, &committed)?,
                        };
                        if let Some(message) = message {
                            let rejection = AccountRejection::CreditPolicyDeferred { message };
                            dropped.push(DroppedTx::new(index, tx, rejection));
                            continue;
                        }
                    }
                    candidate = committed;
                }
                outputs_by_tx.push(tx_outputs);
                events.extend(tx_events);
                consensus_effects.extend(tx_effects);
                applied.push(tx);
            }
            MutationDecision::Rejected {
                rejection,
                events: _,
            } => {
                dropped.push(DroppedTx::new(index, tx, rejection));
                if stop_on_rejection {
                    break;
                }
            }
        }
    }
    Ok(WindowExecution {
        candidate,
        applied,
        outputs_by_tx,
        events,
        consensus_effects,
        dropped,
        unreached,
    })
}

/// Propose the next frame for this account.
pub fn propose_account_frame(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    entity_timestamp: u64,
    j_height: u64,
    // Registry tables, not account state: the caller installs the same market
    // the runtime would, or a swap would price itself differently here than
    // in TypeScript.
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
) -> Result<ProposalOutcome, StateError> {
    propose_account_frame_with_selection(
        account,
        identity,
        entity_timestamp,
        j_height,
        AccountProposalSelection::WholeMempool,
        swap_market,
    )
}

/// Propose one canonical window for this account.
pub fn propose_account_frame_with_selection(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    entity_timestamp: u64,
    j_height: u64,
    selection: AccountProposalSelection,
    swap_market: &std::sync::Arc<crate::SwapMarketPolicy>,
) -> Result<ProposalOutcome, StateError> {
    if account.pending().is_some() {
        // One proposal per height. The peer either acks it or wins the
        // collision; a second frame here would fork our own chain.
        return Ok(ProposalOutcome::Idle {
            dropped: Vec::new(),
        });
    }
    let prepared = prepare_selection(account, selection)?;
    let preserves_mempool = prepared.preserves_mempool();
    let window = prepared.into_window();
    if window.is_empty() {
        return Ok(ProposalOutcome::Idle {
            dropped: Vec::new(),
        });
    }
    // Dual Runtime peers may observe the same bilateral Account at different
    // Entity clocks. The canonical TypeScript proposer never lets a new frame
    // move behind the already committed Account watermark: doing so would
    // produce a frame the receiver rejects even though both sides agree on
    // the previous state. Keep this clamp here, inside the Account machine,
    // so every caller (resident, batch and replay) uses the same rule.
    let timestamp = account.current().map_or(entity_timestamp, |current| {
        entity_timestamp.max(current.frame.timestamp)
    });
    let height = account.current_height() + 1;
    let context = AccountExecutionContext::with_market(
        timestamp,
        timestamp,
        j_height,
        account.current_height(),
        j_height,
        std::sync::Arc::clone(swap_market),
    )
    .with_settlement(account.settlement_execution_context(account.local_board_authority()));
    let proposer = account.replica().owner_side();
    let execution = execute_window(
        account.replica(),
        proposer,
        window,
        &context,
        false,
        account.creditor.as_deref(),
        account.payee_refused_last(),
    )?;
    let WindowExecution {
        mut candidate,
        applied,
        outputs_by_tx,
        events: _,
        consensus_effects,
        dropped,
        unreached,
    } = execution;
    // A rejection the machine itself caused is not a dropped transaction. A
    // deferred row (e.g. a swap_resolve held by the signed-settlement freeze)
    // stays queued for the next frame; TS classifies retry before
    // throwCriticalProposalFailure, so only removals are critical.
    if let Some((kind, reason)) = dropped
        .iter()
        .filter(|row| row.disposition == Disposition::Removed)
        .find_map(|row| {
            critical_kind(&row.tx, &row.rejection).map(|kind| (kind, row.rejection.message()))
        })
    {
        return Err(StateError::CriticalProposalFailure { kind, reason });
    }
    if preserves_mempool {
        let mut consumed = applied.clone();
        consumed.extend(
            dropped
                .iter()
                .filter(|row| row.disposition == Disposition::Removed)
                .map(|row| row.tx.clone()),
        );
        account.remove_mempool_multiplicities(&consumed)?;
    }
    // Capacity rejections go back on the queue, in their original order and
    // ahead of anything admitted since, so the next frame retries them.
    let deferred: Vec<AccountTx> = dropped
        .iter()
        .filter(|dropped| dropped.disposition == Disposition::Deferred)
        .map(|dropped| dropped.tx.clone())
        .chain(unreached)
        .collect();
    if !preserves_mempool && !deferred.is_empty() {
        account.restore_mempool_front(deferred)?;
    }
    if applied.is_empty() {
        return Ok(ProposalOutcome::Idle { dropped });
    }
    // TS proposal proof compares against the live predecessor, while its
    // nonce comes from the isolated candidate. Publishing activation here
    // would leak an unacknowledged settlement proof and suppress re-signing.
    let candidate_next_nonce = account
        .preview_consensus_effects(&consensus_effects)?
        .next_proof_nonce;
    let account_state_root = candidate.refresh_account_state_root()?;
    // The recovery proof for the state this frame commits to. Not part of the
    // frame — the counterparty checks the state root, not our proof — but the
    // Entity commits it in the account leaf, so a frame that moved the state
    // and left last frame's proof standing is a leaf nobody else computes.
    //
    // A jurisdiction without a transformer requires no dispute proof.
    let proposal_dispute = match candidate.clause_evaluator().copied() {
        None => None,
        Some(transformer) => {
            account.refresh_dispute_draft(&candidate, &transformer, candidate_next_nonce)?
        }
    };
    let (dispute_signature, dispute_hanko) = match proposal_dispute.as_ref() {
        Some(dispute) if dispute.hanko.is_none() => {
            let (signature, hanko) = identity.sign_frame_with_raw(&dispute.hash)?;
            (Some(signature), Some(hanko))
        }
        Some(_) | None => (None, None),
    };
    let transaction_count = applied.len();
    let frame = AccountFrame {
        height,
        timestamp,
        j_height,
        txs: applied,
        prev_frame_hash: account.prev_frame_hash(),
        account_state_root,
    };
    let state_hash = frame.hash()?;
    let (signature, hanko) = identity.sign_frame_with_raw(&state_hash)?;
    // TypeScript publishes only this proposal status line. Transaction
    // handler events are speculative and never enter a later ACK frame.
    let published_events = vec![format!(
        "🚀 Proposed frame {height} with {} transactions",
        transaction_count,
    )];
    // Pending consensus and this transient proposal view need the same exact
    // effects. Share the immutable vectors until the proposal view is dropped;
    // the later ACK then recovers sole ownership without copying their bodies.
    let outputs_by_tx = Arc::new(outputs_by_tx);
    account.set_pending(PendingFrame {
        // `set_pending` decides whether this proposal carries the ack we owe.
        bundled_ack: None,
        proposal_dispute: proposal_dispute.clone(),
        frame: frame.clone(),
        state_hash,
        hanko: hanko.clone(),
        candidate,
        outputs_by_tx: Arc::clone(&outputs_by_tx),
        consensus_effects,
    });
    // The worker that created this witness already owns the Account envelope.
    // Retain it here instead of launching another sharded round after Entity
    // certification merely to copy the same bytes back into this Account.
    // The returned dispute below remains the pre-attach clone, so Entity keeps
    // the exact same secondary manifest entry and presigned witness.
    if let (Some(dispute), Some(hanko)) = (&proposal_dispute, &dispute_hanko) {
        account.attach_locally_signed_dispute_hanko(dispute.hash, hanko.clone())?;
    }
    let bundled_ack = account
        .pending()
        .and_then(|pending| pending.bundled_ack.clone());
    Ok(ProposalOutcome::Proposed(Box::new(ProposedFrame {
        frame,
        state_hash,
        signature,
        hanko,
        dispute_signature,
        dispute_hanko,
        dropped,
        dispute: proposal_dispute,
        events: published_events,
        outputs_by_tx,
        bundled_ack,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CanonicalValue;
    use num_bigint::BigInt;

    fn swap_offer() -> AccountTx {
        AccountTx::SwapOffer {
            offer_id: "offer-1".into(),
            give_token_id: 1,
            give_token_decimals: 6,
            give_amount: BigInt::from(1),
            want_token_id: 2,
            want_token_decimals: 18,
            want_amount: BigInt::from(1),
            max_fee: BigInt::from(0),
            min_net_receive: BigInt::from(1),
            time_in_force: None,
            price_ticks: None,
        }
    }

    fn object(name: &str, value: CanonicalValue) -> CanonicalValue {
        CanonicalValue::Object(vec![(name.into(), value)])
    }

    fn swap_resolve() -> AccountTx {
        AccountTx::SwapResolve {
            offer_id: "offer-1".to_string(),
            give_token_id: 1,
            want_token_id: 2,
            expected_resting_give_amount: BigInt::from(1),
            give_amount: BigInt::from(1),
            want_amount: BigInt::from(1),
            fee_amount: BigInt::from(0),
            cancel_remainder: false,
            comment: None,
        }
    }

    fn payment() -> AccountTx {
        AccountTx::DirectPayment {
            token_id: crate::TokenId::new(1).expect("token"),
            amount: BigInt::from(1),
            forward_amount: None,
            route: Vec::new(),
            description: None,
            from_entity_id: format!("0x{}", "11".repeat(32)),
            to_entity_id: format!("0x{}", "22".repeat(32)),
            delivery_mode: crate::DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        }
    }

    /// A rejected half of a pair (matched fill, cross-J leg, settlement step)
    /// stops the proposal. User-authored work and a lock that has no room or comes too late do not.
    #[test]
    fn only_paired_transactions_are_critical() {
        let pull = object("pullId", CanonicalValue::String("pull-1".into()));
        let settle = |kind: &str| AccountTx::SettleTransition {
            data: object("kind", CanonicalValue::String(kind.into())),
        };
        let invalid = AccountRejection::from(crate::ValidationRejection::SwapOfferId);
        let late = AccountRejection::CrossJOpeningLate;
        let full = AccountRejection::ExposureCapacity {
            message: "capacity".into(),
        };
        let close = AccountTx::CrossPullClose { data: pull.clone() };
        let lock = AccountTx::CrossPullLock { data: pull };
        for (tx, rejection, expected) in [
            (swap_resolve(), &invalid, Some("swap_resolve")),
            (lock.clone(), &invalid, Some("cross_pull_lock")),
            (lock.clone(), &late, None),
            (lock, &full, None),
            (swap_offer(), &invalid, None),
            (close, &invalid, Some("cross_pull_close")),
            (settle("sign"), &invalid, Some("settle_transition")),
            (settle("upsert"), &invalid, None),
            (payment(), &invalid, None),
        ] {
            assert_eq!(critical_kind(&tx, rejection), expected, "{tx:?}");
        }
    }

    /// Only a "not yet" is a retry; a payer's own invalid transaction is not
    /// requeued for ever.
    #[test]
    fn only_returning_capacity_and_settlement_freeze_are_retried() {
        let lock = AccountTx::CrossPullLock {
            data: object("leg", CanonicalValue::String("source".into())),
        };
        let policy = AccountRejection::CreditPolicyDeferred {
            message: "limit".into(),
        };
        let late = AccountRejection::CrossJOpeningLate;
        for (rejection, reason) in [
            (&policy, Some(OpeningRefusal::NoMoney)),
            (&late, Some(OpeningRefusal::TooLate)),
        ] {
            assert_eq!(opening_end(&lock, rejection), reason);
        }
        let exposure = AccountRejection::ExposureCapacity {
            message: "capacity".into(),
        };
        let frozen = AccountRejection::SettlementSignedAccountFrozen {
            tx_type: "direct_payment",
        };
        for (tx, rejection, expected) in [
            (
                payment(),
                &AccountRejection::HtlcLockCapacity { maximum: 32 },
                true,
            ),
            (payment(), &frozen, true),
            (swap_resolve(), &exposure, true),
            (lock.clone(), &frozen, true),
            (lock.clone(), &exposure, false),
            (lock, &policy, false),
            (payment(), &policy, true),
            (payment(), &exposure, false),
            (
                payment(),
                &AccountRejection::DeltaRowLimitExceeded {
                    attempted: 9,
                    maximum: 8,
                },
                false,
            ),
        ] {
            assert_eq!(is_retryable(&tx, rejection), expected, "{tx:?}");
        }
    }
}
