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
use super::deadline::{ACCOUNT_NETWORK_ALLOWANCE_MS, is_clock_refusable, is_credit_refusable};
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

/// RIGHT signed this frame below a refusal: below its own later refusal of a LEFT
/// frame, or before it saw our latest one. We never ACK it, whatever it carries.
/// While LEFT has a frame of its own pending, it ignores RIGHT's anyway.
pub(super) fn is_below_refusal(
    account: &AccountConsensus,
    frame_proof: Option<&CounterpartyDispute>,
    proposer: Side,
) -> bool {
    let Some(frame) = frame_proof.filter(|_| proposer == Side::Right) else {
        return false;
    };
    let stored = account
        .counterparty_dispute()
        .map(CounterpartyDispute::rank);
    let own = account.dispute().map_or((0, false), DisputeDraft::rank);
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
    let pending_nonce = account
        .pending()
        .and_then(|pending| pending.proposal_dispute.as_ref())
        .map(|proof| proof.nonce);
    // RIGHT may lose any frame to LEFT at any time, so it can drop any. An honest
    // RIGHT refuses only clock-priced or local credit-policy frames of LEFT.
    if (account.replica().owner_side() == Side::Left
        && !below_own
        && !clock_refusable
        && !credit_refusable)
        || has_signed_settlement(account)?
        || proof.nonce != account.dispute().map_or(0, |own| own.nonce) + 1
        || committed_body(account)? != Some(proof.proof_body_hash)
    {
        return Ok(None);
    }
    let fresh_until = frame.timestamp.saturating_add(REFUSED_FRAME_MIN_AGE_MS);
    if clock_refusable && !below_own && clock.entity_timestamp < fresh_until {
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
            let Some((height, evicted_txs)) = account.evict_refused_pending() else {
                return Ok(None);
            };
            let events = vec![format!(
                "🚫 REFUSED: Discarded our frame {height}, evicted {} tx(s)",
                evicted_txs.len()
            )];
            return Ok(Some(StandaloneInputOutcome::Withdrawn {
                events,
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
            let Some((height, evicted_txs)) = account.evict_refused_pending() else {
                return Ok(None);
            };
            let events = vec![format!(
                "🚫 REFUSED: Discarded our frame {height}, evicted {} tx(s)",
                evicted_txs.len()
            )];
            return Ok(Some(StandaloneInputOutcome::Withdrawn {
                events,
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
