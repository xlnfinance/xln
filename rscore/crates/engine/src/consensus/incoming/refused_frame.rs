//! Withdraw a signed frame that its receiver will never accept.
//!
//! Parity target: `core/account/consensus/incoming/refused-frame.ts`.
//!
//! P signed F at H+1 with dispute proof nonce n. F reached Q too late for a term
//! priced by the clock, and Q's clock only grows, so Q never ACKs F. Q signs the
//! unchanged committed state H once more at nonce n+1 and sends that Hanko.
//!
//! One rule protects both sides: a signed frame is dropped only by its signer,
//! and only with a peer Hanko that beats it on chain. If Q starts a dispute with
//! F (n), P answers with H (n+1). P never drops F by its own clock, because Q may
//! have accepted F already.
//!
//! Q may have its own frame G at H+1 in flight; then Q is RIGHT. Counterexample:
//! G forwards a lock. Q refuses F and drops G, the lock dies, Q refunds the
//! payer. P kept G, reveals the secret on chain and takes the lock, and Q has no
//! newer Hanko of P. So Q keeps G and sends it again behind the refusal. G is now
//! below the refusal that Q signed and can never commit. The same rule applies in
//! the other direction: LEFT signs H above both, Q drops G and signs it again.

use crate::consensus::replica::{AccountConsensus, DisputeDraft};
use crate::consensus::signing::SigningIdentity;
use crate::dispute::proof_body_hash;
use crate::error::StateError;
use crate::tx::handlers::settlement::{is_settlement_hanko, signed_settlement_tokens};
use crate::{CounterpartyDispute, Side};

use super::apply::{IncomingOutcome, ReceiverClock, rejected};
use super::deadline::{
    ACCOUNT_NETWORK_ALLOWANCE_MS, is_clock_refusable, is_credit_refusable, is_late_opening,
};
use super::types::StandaloneInputOutcome;

/// `REFUSED_FRAME_MIN_AGE_MS`: a refused frame younger than this by its signer's
/// clock means that the two clocks disagree. Signing it again would be refused
/// again, at network speed.
const REFUSED_FRAME_MIN_AGE_MS: u64 = ACCOUNT_NETWORK_ALLOWANCE_MS / 3;

pub(super) fn committed_body(account: &AccountConsensus) -> Result<Option<[u8; 32]>, StateError> {
    let replica = account.replica();
    replica
        .clause_evaluator()
        .map(|transformer| proof_body_hash(replica, transformer))
        .transpose()
}

/// A settlement Hanko in a frame or in the workspace reserves its nonce: with H
/// signed above it the peer would settle and then dispute with the old balances.
pub(super) fn has_signed_settlement(account: &AccountConsensus) -> Result<bool, StateError> {
    let in_frame = account
        .pending()
        .is_some_and(|pending| pending.frame.txs.iter().any(is_settlement_hanko));
    let in_workspace = signed_settlement_tokens(account.replica())
        .map_err(StateError::TransitionFailed)?
        .is_some();
    Ok(in_frame || in_workspace)
}

/// A bank refuses a savings deposit for its terms, not for its clock.
fn holds_deposit(txs: &[crate::AccountTx]) -> bool {
    txs.iter()
        .any(|tx| matches!(tx, crate::AccountTx::LendingFund { .. }))
}

/// RIGHT signed this frame below a refusal: below its own later refusal of a LEFT
/// frame, or before it saw our latest one. We never ACK it, whatever it carries.
/// While LEFT has a frame of its own pending, it ignores RIGHT's anyway.
///
/// A late frame of LEFT stays late, so its clock refuses every copy. Bank terms may
/// change back, but our Hanko above the deposit stays: a copy of it is refused again.
pub(super) fn is_below_refusal(
    account: &AccountConsensus,
    txs: &[crate::AccountTx],
    frame_proof: Option<&CounterpartyDispute>,
    proposer: Side,
) -> bool {
    let Some(frame) = frame_proof else {
        return false;
    };
    let own = account.dispute().map_or((0, false), DisputeDraft::rank);
    if proposer == Side::Left {
        return holds_deposit(txs) && own.0 > frame.nonce;
    }
    let stored = account
        .counterparty_dispute()
        .map(CounterpartyDispute::rank);
    stored.is_some_and(|stored| stored > frame.rank())
        || (account.pending().is_none() && frame.rank() <= own)
}

/// We signed H above our own pending frame G, and the peer may hold both Hankos.
/// So G can no longer commit: its state would lose on chain to H. And only a peer
/// Hanko above H may end G: without one the peer still enforces G on chain.
pub(super) fn is_pending_below_own_proof(account: &AccountConsensus) -> bool {
    let signed = account
        .pending()
        .and_then(|pending| pending.proposal_dispute());
    let own = account.dispute().map(DisputeDraft::rank);
    signed.is_some_and(|signed| own.is_some_and(|own| own > signed.rank()))
}

pub(super) fn refuse_stale_frame(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    proposer: Side,
    frame_proof: Option<&CounterpartyDispute>,
    reason: String,
) -> Result<IncomingOutcome, StateError> {
    // No signed state exists before H=1.
    let refusable = account.current_height() > 0 && !has_signed_settlement(account)?;
    let (Some(frame_proof), Some(body)) =
        (frame_proof.filter(|_| refusable), committed_body(account)?)
    else {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_DEADLINE_INVALID:{reason}"
        )));
    };
    // Above F. A RIGHT frame may be older than RIGHT's own refusal: then above that
    // one too. A late copy of a LEFT frame must not raise the nonce: LEFT may have
    // signed its next frame already.
    let stored = account
        .counterparty_dispute()
        .filter(|_| proposer == Side::Right)
        .map_or(0, |proof| proof.nonce);
    let nonce = 1 + frame_proof.nonce.max(stored);
    let parties = account.replica().state().identity();
    let draft = DisputeDraft::unsigned(parties, body, nonce, proposer == Side::Left);
    let (signature, hanko) = identity.sign_frame_with_raw(&draft.hash)?;
    let proof = Box::new(CounterpartyDispute {
        hanko: Some(hanko),
        hash: draft.hash,
        proof_body_hash: draft.proof_body_hash,
        nonce: draft.nonce,
        proposer_is_left: draft.proposer_is_left,
    });
    // A resent F meets our answer, or a frame we signed above it: the same answer
    // goes out once more and nothing changes. The Hanko leaves only in that
    // answer, so the Account keeps none for this draft.
    if account
        .dispute()
        .is_none_or(|own| draft.rank() > own.rank())
    {
        let next_nonce = account.next_proof_nonce().max(nonce + 1);
        account.replace_dispute_draft(draft, next_nonce);
    }
    Ok(IncomingOutcome::Refused {
        events: vec![format!(
            "⏳ Refused a late frame, signed the committed state again: {reason}"
        )],
        proof,
        signature: Box::new(signature),
    })
}

impl crate::AccountFrame {
    /// A target hub on LEFT pays the pull. A source, a cohort or mixed
    /// operations cannot use the repayment exception.
    pub fn isolated_target_token(&self) -> Option<crate::TokenId> {
        use crate::CanonicalValue;
        use crate::cross_j_route::{field, opening_pull, text};
        let [crate::AccountTx::CrossPullLock { data }] = self.txs.as_slice() else {
            return None;
        };
        let pull = opening_pull(data)?;
        if text(data, "leg")? != "target"
            || !matches!(field(pull, "signedAmount")?, CanonicalValue::BigInt(amount) if amount.sign() == num_bigint::Sign::Minus)
        {
            return None;
        }
        let CanonicalValue::Number(id) = field(pull, "tokenId")? else {
            return None;
        };
        crate::TokenId::new(id.as_str().parse().ok()?).ok()
    }
}

impl AccountConsensus {
    fn returns_target_debt(&self, token: crate::TokenId, frame: &crate::AccountFrame) -> bool {
        let [
            crate::AccountTx::DirectPayment {
                token_id,
                amount,
                route,
                from_entity_id,
                to_entity_id,
                delivery_mode: crate::DeliveryMode::Direct,
                trusted_gateway_entity_id: None,
                ..
            },
        ] = frame.txs.as_slice()
        else {
            return false;
        };
        let state = self.replica().state();
        *token_id == token
            && from_entity_id == &state.identity().right().as_hex()
            && to_entity_id == &state.identity().left().as_hex()
            && route.as_slice() == std::slice::from_ref(to_entity_id)
            && amount.sign() == num_bigint::Sign::Plus
            && state
                .delta(token)
                .is_some_and(|d| amount <= &-(d.ondelta() + d.offdelta()))
    }

    /// Read before ACK application. Only the repayment of this token can
    /// commit as a prefix of a refused retry. Normal ACK checks still run.
    pub fn target_refusal_prefix(
        &self,
        ack: &crate::IncomingAck,
        frame: &crate::AccountFrame,
    ) -> bool {
        let Some(token) = frame.isolated_target_token() else {
            return false;
        };
        self.current_height() > 0
            && match self.pending() {
                Some(pending) => {
                    ack.height == pending.frame.height
                        && ack.frame_hash == pending.state_hash
                        && self.returns_target_debt(token, &pending.frame)
                }
                None => self.current().is_some_and(|head| {
                    head.frame.height == ack.height && head.state_hash == ack.frame_hash
                }),
            }
    }

    pub fn retrying_refused_target(&self, ack_hash: &[u8; 32]) -> bool {
        self.replica().owner_side() == Side::Left
            && self.last_rollback_frame_hash() == Some(ack_hash)
            && self
                .current()
                .is_some_and(|current| &current.state_hash == ack_hash)
    }
}

/// Admission to replay only. The ordinary full witness, post-state, root
/// and credit checks must all succeed before rollback restores the pull.
pub(super) fn can_replay_repayment(
    account: &AccountConsensus,
    frame: &crate::AccountFrame,
    proof: Option<&CounterpartyDispute>,
) -> Result<bool, StateError> {
    let (Some(pending), Some(peer), Some(received), Some(own)) = (
        account.pending(),
        account.counterparty_dispute(),
        proof,
        account.dispute(),
    ) else {
        return Ok(false);
    };
    let Some(token) = pending.frame.isolated_target_token() else {
        return Ok(false);
    };
    Ok(peer.proposer_is_left
        && peer.hanko.is_some()
        && !received.proposer_is_left
        && pending
            .proposal_dispute()
            .is_some_and(|p| p.nonce == own.nonce)
        && own.nonce.checked_add(1) == Some(peer.nonce)
        && received.nonce > peer.nonce
        && account.returns_target_debt(token, frame)
        && !has_signed_settlement(account)?
        && committed_body(account)? == Some(peer.proof_body_hash))
}

/// Our pending frame opens a pair that may open no more. An honest peer never signs it.
pub(super) fn is_pending_opening_late(account: &AccountConsensus, now_ms: u64) -> bool {
    account.pending().is_some_and(|pending| {
        let mut txs = pending.frame.txs.iter();
        txs.any(|tx| is_late_opening(tx, now_ms))
    })
}

/// `None` when this proof does not refuse our pending frame.
pub(super) fn withdraw_refused_frame(
    account: &mut AccountConsensus,
    proof: &CounterpartyDispute,
    clock: ReceiverClock,
) -> Result<Option<StandaloneInputOutcome>, StateError> {
    let Some(frame) = account.pending().map(|pending| &pending.frame) else {
        return Ok(None);
    };
    let clock_refusable = !frame.txs.is_empty() && frame.txs.iter().all(is_clock_refusable);
    let credit_refusable = frame.txs.iter().any(is_credit_refusable)
        && !frame
            .txs
            .iter()
            .any(super::deadline::is_non_evictable_cross_j_credit_tx);
    let has_clock_credit_tx = frame
        .txs
        .iter()
        .any(super::deadline::is_clock_credit_refusable);
    let below_own = is_pending_below_own_proof(account);
    // Rolled back like any frame. The late lock then goes without its sibling, fails its own check
    // at the next proposal and is dropped there.
    let late_opening = is_pending_opening_late(account, clock.entity_timestamp);
    let pending_nonce = account
        .pending()
        .and_then(|pending| pending.proposal_dispute.as_ref())
        .map(|proof| proof.nonce);
    let target_refusal = account.replica().owner_side() == Side::Left
        && !below_own
        && !late_opening
        && account.current_height() > 0
        && proof.proposer_is_left
        && pending_nonce.is_some()
        && pending_nonce == account.dispute().map(|p| p.nonce)
        && frame.isolated_target_token().is_some();
    // RIGHT may lose any frame to LEFT at any time, so it can drop any. An honest
    // RIGHT refuses only clock-priced or local credit-policy frames of LEFT.
    if (account.replica().owner_side() == Side::Left
        && !below_own
        && !clock_refusable
        && !credit_refusable
        && !target_refusal
        && !late_opening)
        || has_signed_settlement(account)?
        || proof.nonce != account.dispute().map_or(0, |own| own.nonce) + 1
        || committed_body(account)? != Some(proof.proof_body_hash)
    {
        return Ok(None);
    }
    if target_refusal {
        // A refusal is evidence about H, never permission to drop either opening.
        account.store_counterparty_dispute(proof.clone());
        return Ok(Some(StandaloneInputOutcome::Applied { events: Vec::new() }));
    }
    // Nothing resends a frame while both sides stay online, so a refused deposit does not wait.
    // It is signed again once and the second refusal drops it, so it cannot loop.
    let waits = clock_refusable && !holds_deposit(&frame.txs) && !below_own;
    let fresh_until = frame.timestamp.saturating_add(REFUSED_FRAME_MIN_AGE_MS);
    if waits && clock.entity_timestamp < fresh_until {
        let event = format!(
            "⏳ Frame {} refused while fresh: the clocks disagree, waiting for the next resend",
            frame.height
        );
        return Ok(Some(StandaloneInputOutcome::Applied {
            events: vec![event],
        }));
    }
    let own_nonce = account.dispute().map_or(0, |own| own.nonce);
    let retried_after_refusal = account.counterparty_dispute().is_some_and(|cp| {
        account.last_rollback_frame_hash() == Some(&cp.hash) && cp.nonce + 1 == own_nonce
    });
    account.store_counterparty_dispute(proof.clone());
    if !clock_refusable
        && !below_own
        && credit_refusable
        && pending_nonce.is_none_or(|nonce| proof.nonce > nonce)
    {
        if account.replica().owner_side() == Side::Left || retried_after_refusal {
            let Some((event, evicted_txs)) = account.evict_refused_pending() else {
                return Ok(None);
            };
            return Ok(Some(StandaloneInputOutcome::Withdrawn {
                events: vec![event],
                evicted_txs,
            }));
        }
        // RIGHT can hit is_below_refusal once when an older copy bumped LEFT's nonce.
        // Roll back once to re-sign at proof.nonce + 1; a second refusal evicts.
        account.note_rollback_winner(proof.hash);
    } else if clock_refusable
        && !below_own
        && has_clock_credit_tx
        && pending_nonce.is_none_or(|nonce| proof.nonce > nonce)
    {
        if retried_after_refusal {
            let Some((event, evicted_txs)) = account.evict_refused_pending() else {
                return Ok(None);
            };
            return Ok(Some(StandaloneInputOutcome::Withdrawn {
                events: vec![event],
                evicted_txs,
            }));
        }
        // First refusal may be clock skew; record the proof hash so a second
        // refusal after re-signing evicts request_collateral instead of looping.
        account.note_rollback_winner(proof.hash);
    }
    let events = account
        .rollback_pending()?
        .map(|rolled_back| rolled_back.event())
        .into_iter()
        .collect();
    Ok(Some(StandaloneInputOutcome::Withdrawn {
        events,
        evicted_txs: Vec::new(),
    }))
}
