//! Building, executing and signing our own account frame.
//!
//! Parity target: core/account/consensus/proposal/{propose,frame,transactions}.ts.
//! A caller may use the whole mempool or one exact selected sub-multiset. A
//! transaction that its own handler rejects is dropped from the frame rather
//! than failing the proposal, and the frame commits the candidate state the
//! surviving transactions produced.

use std::sync::Arc;

use crate::consensus::frame::hash::AccountFrame;
use crate::consensus::incoming::deadline::{
    is_clock_refusable, is_credit_refusable, is_non_evictable_cross_j_credit_tx,
};
use crate::consensus::replica::{AccountConsensus, PendingFrame};
use crate::consensus::signing::SigningIdentity;
use crate::cross_j_route::{field, text};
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

/// Parity target: `ACCOUNT_TX_FAILURE_DISPOSITIONS`
/// (core/account/consensus/proposal/transactions.ts).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Disposition {
    /// Requeued for the next frame — the rejection was a "not yet".
    Deferred,
    /// Dropped from the queue: the rejection was about the transaction.
    Removed,
}

/// Whether a rejected transaction goes back on the queue or is dropped.
///
/// Parity target: `proposalFailureDisposition`
/// (core/account/consensus/proposal/transactions.ts): a capacity rejection or
/// the signed-settlement freeze is a "not yet", so the transaction is deferred
/// to the next frame rather than deleted. Everything else is a decision about
/// the transaction itself.
fn is_retryable(tx: &AccountTx, rejection: &AccountRejection) -> bool {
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
        // The peer can spend or revoke the capacity a queued fill or opening was
        // admitted on. Both wait for it to return.
        AccountRejection::ExposureCapacity { .. } => matches!(
            tx,
            AccountTx::SwapResolve { .. } | AccountTx::CrossPullLock { .. }
        ),
        _ => crate::tx::dispute_gas_budget::opening_deferred(tx, &rejection.message()),
    }
}

fn queued_pull_ids<'a>(txs: impl IntoIterator<Item = &'a AccountTx>) -> Vec<String> {
    txs.into_iter()
        .filter_map(|tx| match tx {
            AccountTx::CrossPullLock { data } => text(data, "pullId").map(str::to_owned),
            _ => None,
        })
        .collect()
}

/// A source lock that waits keeps its offer waiting: dropping either one loses
/// the paired cohort.
fn offer_awaits_deferred_pull(
    candidate: &AccountReplica,
    queued_pulls: &[String],
    tx: &AccountTx,
) -> bool {
    let AccountTx::SwapOffer {
        cross_jurisdiction: Some(route),
        ..
    } = tx
    else {
        return false;
    };
    field(route, "sourcePull")
        .and_then(|pull| text(pull, "pullId"))
        .is_some_and(|id| {
            candidate.state().pull(id).is_none() && queued_pulls.iter().any(|queued| queued == id)
        })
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
    let critical = match tx {
        AccountTx::SwapResolve { .. } | AccountTx::CrossPullLock { .. } => true,
        AccountTx::SwapOffer {
            cross_jurisdiction, ..
        } => cross_jurisdiction.is_some(),
        // The peer chooses when its ACK arrives, so a close queued in time can
        // come up after D_source. From then on only a dispute settles the pull.
        AccountTx::CrossPullClose { .. } => {
            !matches!(rejection, AccountRejection::CrossJSourceCloseExpired)
        }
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
    unselected: &[AccountTx],
    context: &AccountExecutionContext,
    stop_on_rejection: bool,
    creditor: Option<&crate::credit_policy::CreditorContext>,
) -> Result<WindowExecution, StateError> {
    let mut candidate = base.clone();
    let queued_pulls = queued_pull_ids(window.iter().chain(unselected));
    let mut applied = Vec::with_capacity(window.len());
    let mut outputs_by_tx = Vec::with_capacity(window.len());
    let mut events = Vec::new();
    let mut consensus_effects = Vec::new();
    let mut dropped = Vec::new();
    let mut unreached = Vec::new();
    for (index, admitted_tx) in window.into_iter().enumerate() {
        // Enforce pairwise frame isolation across every already-accepted tx so a
        // neutral prefix never lets settlement Hanko mix with debt growth or
        // evictable credit mix with non-evictable cross-J credit.
        let mixes_cross_j_and_evictable_credit = (is_credit_refusable(&admitted_tx)
            && applied.iter().any(is_non_evictable_cross_j_credit_tx))
            || (is_non_evictable_cross_j_credit_tx(&admitted_tx)
                && applied.iter().any(is_credit_refusable));
        let other_kind = mixes_cross_j_and_evictable_credit
            || applied.iter().any(|accepted| {
                is_clock_refusable(accepted) != is_clock_refusable(&admitted_tx)
                    || (crate::tx::handlers::settlement::is_settlement_hanko(accepted)
                        && can_grow_proposer_debt_risk(&admitted_tx))
                    || (can_grow_proposer_debt_risk(accepted)
                        && crate::tx::handlers::settlement::is_settlement_hanko(&admitted_tx))
            });
        if !unreached.is_empty() || (!stop_on_rejection && other_kind) {
            unreached.push(admitted_tx);
            continue;
        }
        let tx = prepare_transaction(&candidate, admitted_tx)?;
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
                            dropped.push(DroppedTx {
                                index,
                                tx,
                                rejection: AccountRejection::CreditPolicyDeferred { message },
                                disposition: Disposition::Deferred,
                            });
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
                let disposition = if is_retryable(&tx, &rejection)
                    || offer_awaits_deferred_pull(&candidate, &queued_pulls, &tx)
                {
                    Disposition::Deferred
                } else {
                    Disposition::Removed
                };
                dropped.push(DroppedTx {
                    index,
                    tx,
                    rejection,
                    disposition,
                });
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

fn prepare_transaction(candidate: &AccountReplica, tx: AccountTx) -> Result<AccountTx, StateError> {
    let AccountTx::JEventClaim(claim) = tx else {
        return Ok(tx);
    };
    let carried = candidate.state().carried();
    Ok(AccountTx::JEventClaim(crate::prepare_claim_tx(
        candidate.state().identity(),
        &carried.left_pending_j_claims,
        &carried.right_pending_j_claims,
        &claim,
        candidate.state().j_claim_store(),
    )?))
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
        account.mempool(),
        &context,
        false,
        account.creditor.as_deref(),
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

    fn swap_offer(route: Option<CanonicalValue>) -> AccountTx {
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
            cross_jurisdiction: route,
        }
    }

    fn object(name: &str, value: CanonicalValue) -> CanonicalValue {
        CanonicalValue::Object(vec![(name.into(), value)])
    }

    fn swap_resolve() -> AccountTx {
        AccountTx::SwapResolve {
            offer_id: "offer-1".to_string(),
            fill_ratio: 10_000,
            fill_numerator: None,
            fill_denominator: None,
            cancel_remainder: false,
            comment: None,
            fee_token_id: None,
            fee_amount: None,
            execution_give_amount: None,
            execution_want_amount: None,
            resting_give_token_id: None,
            resting_want_token_id: None,
            resting_price_ticks: None,
            resting_give_amount: None,
            resting_want_amount: None,
            resting_quantized_give: None,
            resting_quantized_want: None,
        }
    }

    fn payment() -> AccountTx {
        AccountTx::DirectPayment {
            token_id: crate::TokenId::new(1).expect("token"),
            amount: BigInt::from(1),
            route: Vec::new(),
            description: None,
            from_entity_id: format!("0x{}", "11".repeat(32)),
            to_entity_id: format!("0x{}", "22".repeat(32)),
            delivery_mode: crate::DeliveryMode::Direct,
            trusted_gateway_entity_id: None,
        }
    }

    /// A rejected half of a pair (matched fill, cross-J leg, settlement step)
    /// stops the proposal. User-authored work and an expired source close do not.
    #[test]
    fn only_paired_transactions_are_critical() {
        let pull = object("pullId", CanonicalValue::String("pull-1".into()));
        let settle = |kind: &str| AccountTx::SettleTransition {
            data: object("kind", CanonicalValue::String(kind.into())),
        };
        let invalid = AccountRejection::from(crate::ValidationRejection::SwapOfferId);
        let expired = AccountRejection::CrossJSourceCloseExpired;
        let close = AccountTx::CrossPullClose { data: pull.clone() };
        let lock = AccountTx::CrossPullLock { data: pull.clone() };
        for (tx, rejection, expected) in [
            (swap_resolve(), &invalid, Some("swap_resolve")),
            (lock, &invalid, Some("cross_pull_lock")),
            (swap_offer(Some(pull)), &invalid, Some("swap_offer")),
            (swap_offer(None), &invalid, None),
            (close.clone(), &invalid, Some("cross_pull_close")),
            (close, &expired, None),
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
            data: CanonicalValue::Null,
        };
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
            (lock, &exposure, true),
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
