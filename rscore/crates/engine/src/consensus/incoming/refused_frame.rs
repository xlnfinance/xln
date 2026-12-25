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
use crate::cross_j_route::OpeningRefusal;
use crate::dispute::proof_body_hash;
use crate::error::StateError;
use crate::tx::handlers::settlement::{
    is_settlement_hanko, releases_settlement, signed_settlement_tokens,
};
use crate::{AccountTx, CounterpartyDispute, Side};

use super::apply::{IncomingOutcome, ReceiverClock, rejected};
use super::deadline::{
    ACCOUNT_NETWORK_ALLOWANCE_MS, is_clock_refusable, is_credit_refusable, is_opening_lock,
};
use super::types::{SignedHead, StandaloneInputOutcome};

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

fn settlement_in(
    account: &AccountConsensus,
    counts: fn(&AccountTx) -> bool,
) -> Result<bool, StateError> {
    let in_frame = account
        .pending()
        .is_some_and(|pending| pending.frame.txs.iter().any(counts));
    let in_workspace = signed_settlement_tokens(account.replica())
        .map_err(StateError::TransitionFailed)?
        .is_some();
    Ok(in_frame || in_workspace)
}

/// The Account is busy with a settlement: its Hanko is in our frame, or pinned in
/// the workspace.
pub fn has_signed_settlement(account: &AccountConsensus) -> Result<bool, StateError> {
    settlement_in(account, is_settlement_hanko)
}

/// Once a side can hand over the settlement itself, H signed above it would let the
/// peer settle and then dispute with the old balances. The first step is not that:
/// it holds only the dispute proof for the time after, and nobody can settle with
/// it. It never forbids a refusal.
pub(super) fn hands_over_settlement(account: &AccountConsensus) -> Result<bool, StateError> {
    settlement_in(account, releases_settlement)
}

/// The highest nonce that the proposer signed with this frame. The dispute proof in
/// a settlement step is exactly one above the frame. It is counted, not read:
/// nobody has checked a refused frame's content.
fn highest_signed_nonce(txs: &[AccountTx], proof_nonce: u64) -> u64 {
    proof_nonce + u64::from(txs.iter().any(is_settlement_hanko))
}

/// The nonce that refuses F. It depends on nothing that a repeat of F changes, so
/// every repeat gets the same Hanko and repeats alone never raise a number.
///
/// Above F. A RIGHT frame may be older than RIGHT's own refusal: then above that one
/// too. A late copy of a LEFT frame must not raise the nonce: LEFT may have signed
/// its next frame already. A first settlement step that we signed before F came also
/// has a dispute proof above F: then above that one. A step above F we signed after
/// refusing F, and the peer still needs that first refusal below it.
pub(super) fn refusal_nonce(
    account: &AccountConsensus,
    txs: &[AccountTx],
    frame_nonce: u64,
    proposer: Side,
) -> u64 {
    let stored = account
        .counterparty_dispute()
        .filter(|_| proposer == Side::Right)
        .map_or(0, |proof| proof.nonce);
    let own_frame = account
        .pending()
        .and_then(|pending| Some((pending, pending.proposal_dispute()?.nonce)))
        .filter(|(_, nonce)| *nonce <= frame_nonce)
        .map_or(0, |(pending, nonce)| {
            highest_signed_nonce(&pending.frame.txs, nonce)
        });
    1 + highest_signed_nonce(txs, frame_nonce)
        .max(stored)
        .max(own_frame)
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

/// This answer may be lost, and our next frame counts from its nonce. So that frame
/// carries it, in the ACK of H. When we proposed H ourselves there is no ACK yet:
/// then we sign H once more, as TypeScript does, which may have lost that Hanko
/// behind a dropped frame. With a frame of ours on its way there is no next one.
/// Never sign H beside a stored ACK: H and a refused H+1 may share one Entity frame,
/// and one hash signed twice there is a `ManifestWitnessDuplicate`.
fn carry_refusal_in_ack(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    draft: DisputeDraft,
) -> Result<Option<Box<SignedHead>>, StateError> {
    let height = account.current_height();
    let retained = account
        .outbound_ack()
        .filter(|ack| ack.height == height)
        .map(|ack| (ack.frame_hash, ack.frame_hanko.clone()));
    if let Some((frame_hash, frame_hanko)) = retained {
        account.note_outbound_ack(height, frame_hash, frame_hanko, Some(draft));
        return Ok(None);
    }
    let state_hash = account
        .current()
        .map(|current| current.state_hash)
        .ok_or_else(|| StateError::TransitionFailed("ACCOUNT_REFUSAL_HEAD_MISSING".into()))?;
    let (signature, hanko) = identity.sign_frame_with_raw(&state_hash)?;
    account.note_outbound_ack(height, state_hash, hanko.clone(), Some(draft));
    Ok(Some(Box::new(SignedHead {
        height,
        state_hash,
        signature,
        hanko,
    })))
}

pub(super) fn refuse_stale_frame(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    proposer: Side,
    frame_proof: Option<&CounterpartyDispute>,
    txs: &[AccountTx],
    reason: String,
) -> Result<IncomingOutcome, StateError> {
    // No signed state exists before H=1.
    let refusable = account.current_height() > 0 && !hands_over_settlement(account)?;
    let (Some(frame_proof), Some(body)) =
        (frame_proof.filter(|_| refusable), committed_body(account)?)
    else {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_DEADLINE_INVALID:{reason}"
        )));
    };
    let nonce = refusal_nonce(account, txs, frame_proof.nonce, proposer);
    let parties = account.replica().state().identity();
    let draft = DisputeDraft::unsigned(parties, body, nonce, proposer == Side::Left);
    // LEFT signed a later proof than this one, so it waits for no answer. Only the one
    // we still hold goes out again: a new Hanko at this old number could sign a second
    // state there.
    let outrun = proposer == Side::Left
        && account
            .counterparty_dispute()
            .is_some_and(|known| frame_proof.nonce < known.nonce);
    if outrun && account.dispute().is_none_or(|own| own.hash != draft.hash) {
        return Ok(rejected(format!(
            "ACCOUNT_INPUT_FRAME_DEADLINE_INVALID:{reason}"
        )));
    }
    let (signature, hanko) = identity.sign_frame_with_raw(&draft.hash)?;
    let proof = Box::new(CounterpartyDispute {
        hanko: Some(hanko),
        hash: draft.hash,
        proof_body_hash: draft.proof_body_hash,
        nonce: draft.nonce,
        proposer_is_left: draft.proposer_is_left,
    });
    // A resent F meets our answer, or a frame we signed above it: the same answer
    // goes out once more and nothing changes. With a frame of ours pending the
    // Hanko leaves only in that answer, so the Account keeps none for this draft.
    let mut head = None;
    if account
        .dispute()
        .is_none_or(|own| draft.rank() > own.rank())
    {
        let next_nonce = account.next_proof_nonce().max(nonce + 1);
        account.replace_dispute_draft(draft.clone(), next_nonce);
        if account.pending().is_none() {
            head = carry_refusal_in_ack(account, identity, draft)?;
            if let Some(hanko) = &proof.hanko {
                account.attach_locally_signed_dispute_hanko(proof.hash, hanko.clone())?;
            }
        }
    }
    Ok(IncomingOutcome::Refused {
        events: vec![format!(
            "⏳ Refused a frame, signed the committed state again: {reason}"
        )],
        proof,
        signature: Box::new(signature),
        head,
        ended_openings: Vec::new(),
    })
}

/// Refuse the lock of an order for good, and name the order to the parent Entity.
pub(super) fn refuse_opening(
    account: &mut AccountConsensus,
    identity: &SigningIdentity,
    proposer: Side,
    frame_proof: Option<&CounterpartyDispute>,
    reason: OpeningRefusal,
    txs: &[AccountTx],
) -> Result<IncomingOutcome, StateError> {
    let text = reason.as_str().to_string();
    let mut outcome = refuse_stale_frame(account, identity, proposer, frame_proof, txs, text)?;
    if let IncomingOutcome::Refused { ended_openings, .. } = &mut outcome {
        *ended_openings = txs
            .iter()
            .filter(|tx| is_opening_lock(tx))
            .filter_map(|tx| Some((tx.cross_j_order_id()?.to_string(), reason)))
            .collect();
    }
    Ok(outcome)
}

fn evict_refused(account: &mut AccountConsensus) -> Option<StandaloneInputOutcome> {
    let (event, evicted_txs) = account.evict_refused_pending()?;
    Some(StandaloneInputOutcome::Withdrawn {
        events: vec![event],
        evicted_txs,
    })
}

/// `None` when this proof does not refuse our pending frame. When the next frame of
/// the peer carries it, that frame counts from this proof, so it cannot wait.
pub(super) fn withdraw_refused_frame(
    account: &mut AccountConsensus,
    proof: &CounterpartyDispute,
    clock: ReceiverClock,
    carried_by_frame: bool,
) -> Result<Option<StandaloneInputOutcome>, StateError> {
    let Some(frame) = account.pending().map(|pending| &pending.frame) else {
        return Ok(None);
    };
    let clock_refusable = !frame.txs.is_empty() && frame.txs.iter().all(is_clock_refusable);
    let credit_refusable = frame.txs.iter().any(is_credit_refusable);
    let opening = frame.txs.iter().any(is_opening_lock);
    let has_clock_credit_tx = frame
        .txs
        .iter()
        .any(super::deadline::is_clock_credit_refusable);
    let below_own = is_pending_below_own_proof(account);
    let pending_nonce = account
        .pending()
        .and_then(|pending| pending.proposal_dispute.as_ref())
        .map(|proof| proof.nonce);
    // An honest refusal is the next nonce after all that we signed, or one more when
    // the peer had signed the first step of a settlement before our frame came.
    let highest = account
        .dispute()
        .map_or(0, |own| own.nonce)
        .max(highest_signed_nonce(
            &frame.txs,
            pending_nonce.unwrap_or_default(),
        ));
    // RIGHT may lose any frame to LEFT at any time, so it can drop any. An honest
    // RIGHT refuses only an opening, a clock-priced or a local credit-policy frame of LEFT.
    if (account.replica().owner_side() == Side::Left
        && !below_own
        && !clock_refusable
        && !credit_refusable
        && !opening)
        || hands_over_settlement(account)?
        || !(highest + 1..=highest + 2).contains(&proof.nonce)
        || committed_body(account)? != Some(proof.proof_body_hash)
    {
        return Ok(None);
    }
    // Nothing resends a frame while both sides stay online, so a refused deposit does not wait.
    // It is signed again once and the second refusal drops it, so it cannot loop.
    let waits = !carried_by_frame && clock_refusable && !holds_deposit(&frame.txs) && !below_own;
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
    // The peer answers an opening once, so its lock never goes back into the queue.
    if opening {
        return Ok(evict_refused(account));
    }
    if !clock_refusable
        && !below_own
        && credit_refusable
        && pending_nonce.is_none_or(|nonce| proof.nonce > nonce)
    {
        if account.replica().owner_side() == Side::Left || retried_after_refusal {
            return Ok(evict_refused(account));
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
            return Ok(evict_refused(account));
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
