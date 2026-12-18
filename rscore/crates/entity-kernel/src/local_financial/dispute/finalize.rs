//! Which signed state ends a dispute, and when it may go on chain
//! (TS `handlers/dispute/{finalize,finalize-admission,finalize-proof}.ts`).

use std::collections::BTreeMap;

use ethabi::{Token, ethereum_types::U256};
use sha3::{Digest, Keccak256};
use xln_rscore_batch::ResidentAccountDisputeView;
use xln_rscore_engine::CounterpartyDispute;
use xln_rscore_protocol::CanonicalValue;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use super::super::dispute_arguments::own_arguments;
use super::super::types::{
    AccountEnvelopeMutation, DisputeFinalizeEntityTx, LocalAccountFinancialView,
};
use super::{
    ZERO_WORD, any_batch, bytes, clause_evaluator, committed_body, entity_word, invalid, last4,
    note_sent_batch, object, parenthesized, proof_digest, push_broadcast, readiness_issues,
    schedule_deadline, set_object_field, status, view, word,
};
use crate::j_batch::{FinalDisputeProof, JBatchState, ProofBody};
use crate::{EntityFrameEvent, EntityKernelError, EntityStateSlice, LocalEntityOutput};

const KIND: &str = "disputeFinalize";

/// The dispute that the Account's `activeDispute` field describes.
pub(crate) struct ActiveDispute {
    pub(crate) started_by_left: bool,
    /// `(nonce, proposerIsLeft)`, the order in which the chain prefers proofs.
    pub(crate) initial_rank: (u64, bool),
    pub(crate) initial_hash: [u8; 32],
    pub(crate) timeout: u64,
    pub(crate) observed_on_chain: bool,
    pub(crate) finalize_queued: bool,
    pub(crate) selected_counter_nonce: Option<u64>,
    selected_counter: Option<(bool, [u8; 32])>,
    pub(crate) recovery: Option<CanonicalValue>,
    starter_initial_arguments: Vec<u8>,
    pub(crate) starter_counter_arguments: Vec<u8>,
    starter_counter_commitment: [u8; 32],
}

impl ActiveDispute {
    pub(crate) fn read(value: &CanonicalValue) -> Result<Self, EntityKernelError> {
        let fields = object(value, KIND, "ACTIVE_DISPUTE")?;
        let hash = |name: &'static str| {
            fields
                .text_field(name)
                .map(|value| word(value, KIND, name))
                .transpose()
        };
        let arguments =
            |name: &'static str| bytes(fields.text_field(name).unwrap_or("0x"), KIND, name);
        let selected_role = fields.bool_field("selectedCounterProposerIsLeft");
        Ok(Self {
            started_by_left: fields
                .bool_field("startedByLeft")
                .ok_or_else(|| invalid(KIND, "STARTER_ROLE"))?,
            initial_rank: (
                fields
                    .u64_field("initialNonce")
                    .ok_or_else(|| invalid(KIND, "INITIAL_NONCE"))?,
                fields
                    .bool_field("initialProposerIsLeft")
                    .ok_or_else(|| invalid(KIND, "INITIAL_PROPOSER_ROLE"))?,
            ),
            initial_hash: hash("initialProofbodyHash")?
                .ok_or_else(|| invalid(KIND, "INITIAL_PROOFBODY_HASH"))?,
            timeout: fields.u64_field("disputeTimeout").unwrap_or(0),
            observed_on_chain: fields.bool_field("observedOnChain") == Some(true),
            finalize_queued: fields.bool_field("finalizeQueued") == Some(true),
            selected_counter_nonce: fields.u64_field("selectedCounterNonce"),
            selected_counter: selected_role.zip(hash("selectedCounterProofbodyHash")?),
            recovery: fields.field("crossJurisdictionRecovery").cloned(),
            starter_initial_arguments: arguments("starterInitialArguments")?,
            starter_counter_arguments: arguments("starterCounterArguments")?,
            starter_counter_commitment: hash("starterCounterProofCommitment")?.unwrap_or(ZERO_WORD),
        })
    }
}

pub(crate) struct FinalProof {
    pub(crate) rank: (u64, bool),
    pub(crate) body: ProofBody,
    pub(crate) body_hash: [u8; 32],
    /// Empty when the chain already knows this proof.
    pub(crate) hanko: Vec<u8>,
    pub(crate) uses_counter: bool,
}

/// The peer's stored proof, when only we know that it beats the one the dispute
/// was started with.
pub(crate) fn outranking_counter<'a>(
    dispute: &'a ResidentAccountDisputeView,
    active: &ActiveDispute,
) -> Option<&'a CounterpartyDispute> {
    dispute.counterparty_dispute.as_ref().filter(|stored| {
        dispute.owner_is_left != active.started_by_left
            && stored.hanko.as_ref().is_some_and(|hanko| !hanko.is_empty())
            && (stored.nonce, stored.proposer_is_left) > active.initial_rank
    })
}

/// The proof this Entity would end the dispute with. `None` after an event that
/// says why it has none yet.
pub(crate) fn select_final_proof(
    dispute: &ResidentAccountDisputeView,
    active: &ActiveDispute,
    counterparty: &str,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Option<FinalProof>, EntityKernelError> {
    let (rank, hash, hanko, uses_counter) = if let Some(nonce) = active.selected_counter_nonce {
        let Some((proposer_is_left, hash)) = active.selected_counter else {
            status(
                events,
                format!("⏳ Selected counter-proof N{nonce} body is not locally available yet"),
            );
            return Ok(None);
        };
        ((nonce, proposer_is_left), hash, Vec::new(), true)
    } else if let Some(stored) = outranking_counter(dispute, active) {
        let rank = (stored.nonce, stored.proposer_is_left);
        let hanko = stored.hanko.clone().unwrap_or_default();
        (rank, stored.proof_body_hash, hanko, true)
    } else {
        (active.initial_rank, active.initial_hash, Vec::new(), false)
    };
    if rank.0 == 0 {
        status(events, "❌ Invalid dispute finalNonce=0 — must be > 0");
        return Ok(None);
    }
    let (body, committed_hash) = committed_body(dispute, KIND)?;
    if committed_hash != hash {
        // Only our stored counterparty proof must sign our committed body. A
        // body the chain chose (initial or on-chain selected counter) may be
        // our own unACKed frame or an older state: its holder finalizes and
        // DisputeFinalized reconciles us.
        if uses_counter && active.selected_counter_nonce.is_none() {
            return Err(invalid(
                KIND,
                format!(
                    "DISPUTE_FROZEN_ACCOUNT_STATE_MISMATCH:finalize:{counterparty}:{}:{}",
                    hex(&hash),
                    hex(&committed_hash)
                ),
            ));
        }
        status(
            events,
            format!(
                "⏳ Dispute final body {} is not our committed state; its holder finalizes",
                hex(&hash)
            ),
        );
        return Ok(None);
    }
    Ok(Some(FinalProof {
        rank,
        body,
        body_hash: hash,
        hanko,
        uses_counter,
    }))
}

/// A counter that only we know must carry the digest we verified when the peer
/// signed it. The chain already bound one that it selected itself.
pub(crate) fn assert_counter_identity(
    state: &EntityStateSlice,
    dispute: &ResidentAccountDisputeView,
    active: &ActiveDispute,
    counterparty: &str,
    proof: &FinalProof,
) -> Result<(), EntityKernelError> {
    let Some(stored) = dispute
        .counterparty_dispute
        .as_ref()
        .filter(|_| proof.uses_counter && active.selected_counter_nonce.is_none())
    else {
        return Ok(());
    };
    let digest = proof_digest(
        state,
        dispute,
        counterparty,
        proof.rank,
        &proof.body_hash,
        &proof.body.watch_seed,
    )?;
    if stored.hash != digest {
        return Err(invalid(
            KIND,
            format!(
                "DISPUTE_COUNTER_FINALIZE_HASH_MISMATCH:{counterparty}:{}:{}",
                hex(&stored.hash),
                hex(&digest)
            ),
        ));
    }
    Ok(())
}

fn finalization_is_queued(
    state: &EntityStateSlice,
    counterparty: &str,
) -> Result<bool, EntityKernelError> {
    let peer = entity_word(counterparty, KIND)?;
    Ok(any_batch(state, |batch| {
        batch
            .dispute_finalizations
            .iter()
            .any(|row| row.counterentity == peer)
    }))
}

fn replace_active(
    counterparty: &str,
    dispute: &ResidentAccountDisputeView,
    dispute_prepare: Option<CanonicalValue>,
    active: CanonicalValue,
) -> (String, AccountEnvelopeMutation) {
    (
        counterparty.to_string(),
        AccountEnvelopeMutation::ReplaceDisputeLifecycle {
            status: dispute.status.clone(),
            dispute_prepare,
            active_dispute: Some(active),
        },
    )
}

/// The Account may be finalized now, or the reason why not.
fn finalize_retry_delay_ms(now_ms: u64, timeout_sec: u64) -> u64 {
    if timeout_sec == 0 {
        return 1_000;
    }
    let timeout_ms = timeout_sec.saturating_mul(1_000);
    if now_ms < timeout_ms {
        return 1_000;
    }
    ((now_ms - timeout_ms) / 2)
        .saturating_add(1_000)
        .clamp(1_000, 30_000)
}

fn admit_finalize<'a>(
    state: &mut EntityStateSlice,
    counterparty: &str,
    dispute: Option<&'a ResidentAccountDisputeView>,
    mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
) -> Result<Result<(&'a ResidentAccountDisputeView, CanonicalValue), String>, EntityKernelError> {
    let last4 = last4(counterparty);
    let Some(dispute) = dispute else {
        return Ok(Err(format!(
            "❌ No account with {last4} - cannot finalize dispute"
        )));
    };
    let Some(mut value) = dispute.active_dispute.clone() else {
        return Ok(Err(format!(
            "❌ No active dispute with {last4} - must call disputeStart first"
        )));
    };
    let active = ActiveDispute::read(&value)?;
    if !active.observed_on_chain {
        return Ok(Err(format!(
            "⏳ disputeFinalize blocked until DisputeStarted is observed on-chain for {last4}"
        )));
    }
    if active.finalize_queued {
        return Ok(Err(format!(
            "ℹ️ disputeFinalize already queued for {last4} (awaiting batch lifecycle)"
        )));
    }
    if finalization_is_queued(state, counterparty)? {
        set_object_field(
            &mut value,
            "finalizeQueued",
            Some(CanonicalValue::Bool(true)),
        );
        mutations.push(replace_active(counterparty, dispute, None, value));
        return Ok(Err(format!(
            "ℹ️ disputeFinalize already present in batch lifecycle for {last4}"
        )));
    }
    let issues = readiness_issues(dispute.dispute_prepare.as_ref(), state.timestamp)?;
    if !issues.is_empty() {
        let timeout_sec = value.u64_field("disputeTimeout").unwrap_or(0);
        let retry_delay_ms = finalize_retry_delay_ms(state.timestamp, timeout_sec);
        schedule_deadline(
            state,
            counterparty,
            state.timestamp.saturating_add(retry_delay_ms),
        )?;
        return Ok(Err(format!(
            "⏳ disputeFinalize blocked until evidence is stable for {last4}: {}",
            issues.join("; ")
        )));
    }
    Ok(Ok((dispute, value)))
}

/// Results of the source chain that the selected proof still waits for, after
/// the plan is computed again from the current routes. The signed Target slot
/// stays writable until the dispute timeout; after it a missing result is zero.
fn missing_recovery_results(
    state: &EntityStateSlice,
    counterparty: &str,
    dispute: &ResidentAccountDisputeView,
    active: &ActiveDispute,
    value: &mut CanonicalValue,
    mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
) -> Result<usize, EntityKernelError> {
    let Some(current) = active.recovery.as_ref() else {
        return Ok(0);
    };
    let recovery =
        crate::cross_j::target_recovery_value(state, counterparty, dispute, Some(current))?;
    let missing = recovery
        .as_ref()
        .map(missing_results)
        .transpose()?
        .unwrap_or(0);
    set_object_field(value, "crossJurisdictionRecovery", recovery);
    mutations.push(replace_active(
        counterparty,
        dispute,
        dispute.dispute_prepare.clone(),
        value.clone(),
    ));
    let now = state.timestamp / 1_000;
    if active.timeout > 0 && now >= active.timeout {
        return Ok(0);
    }
    Ok(missing)
}

fn missing_results(recovery: &CanonicalValue) -> Result<usize, EntityKernelError> {
    let recovery = object(recovery, KIND, "CROSS_J_RECOVERY")?;
    let (Some(CanonicalValue::Array(required)), Some(CanonicalValue::Object(results))) = (
        recovery.field("requiredPullIds"),
        recovery.field("resultsByPullId"),
    ) else {
        return Err(invalid(KIND, "CROSS_J_RECOVERY"));
    };
    Ok(required
        .iter()
        .filter(|id| {
            !matches!(id, CanonicalValue::String(id) if results.iter().any(|(known, _)| known == id))
        })
        .count())
}

/// Seconds from which `Court` accepts this proof from this caller, and whether
/// the proof awaits reveals: it has Payments or Pulls. The starter leaves the
/// other side its own response time after a counter was selected or when such
/// clauses are settled (`Court._starterMinFinalizeTime`).
pub(crate) fn submit_at(
    dispute: &ResidentAccountDisputeView,
    active: &ActiveDispute,
    body: &ProofBody,
) -> Result<(u64, bool), EntityKernelError> {
    let deadline =
        crate::cross_j::proof_body_reveal_deadline(body, clause_evaluator(dispute, KIND)?)?;
    let base = deadline.map_or(active.timeout, |deadline| active.timeout.max(deadline) + 1);
    let caller_is_starter = dispute.owner_is_left == active.started_by_left;
    let grace =
        if caller_is_starter && (active.selected_counter_nonce.is_some() || deadline.is_some()) {
            if active.started_by_left {
                body.right_response_seconds
            } else {
                body.left_response_seconds
            }
        } else {
            0
        };
    Ok((base + u64::from(grace), deadline.is_some()))
}

enum SubmitTime {
    /// The contract accepts the proof now; `None` needs no time check.
    Ready(Option<u64>),
    Wait {
        reason: String,
        retry_at: Option<u64>,
    },
}

/// Mirrors the timing gate of `Account.sol`:
/// - no Payments or Pulls: the non-starter may at once accept the state that the
///   starter chose and signed; its outer Hanko makes that mutual consent;
/// - the starter has no fresh answer of its peer and waits for the timeout;
/// - Payments or Pulls: both wait until every signed reveal deadline has passed.
fn submit_time(
    state: &EntityStateSlice,
    dispute: &ResidentAccountDisputeView,
    active: &ActiveDispute,
    proof: &FinalProof,
) -> Result<SubmitTime, EntityKernelError> {
    let timeout = active.timeout;
    let now = state.timestamp / 1_000;
    let caller_is_starter = dispute.owner_is_left == active.started_by_left;
    let selected = active.selected_counter_nonce.is_some();
    let (submit_at, awaits_reveal) = submit_at(dispute, active, &proof.body)?;
    let wait = |reason: String| SubmitTime::Wait {
        reason,
        retry_at: None,
    };
    let wait_until_submit = |reason: String| SubmitTime::Wait {
        reason,
        retry_at: Some(submit_at.saturating_mul(1_000)),
    };
    Ok(if awaits_reveal && now < submit_at {
        wait_until_submit(format!("⏳ Finalization waits until {submit_at}"))
    } else if awaits_reveal && proof.uses_counter && !selected {
        let retry_delay_ms = finalize_retry_delay_ms(state.timestamp, timeout);
        SubmitTime::Wait {
            reason: "⏳ Counter-proof must be locked on-chain before finalization".to_string(),
            retry_at: Some(state.timestamp.saturating_add(retry_delay_ms)),
        }
    } else if timeout > 0 && now >= submit_at {
        SubmitTime::Ready((awaits_reveal || caller_is_starter || selected).then_some(submit_at))
    } else if selected && caller_is_starter && now >= timeout && now < submit_at {
        wait_until_submit(format!(
            "⏳ Starter waits for non-starter counter-proof grace until {submit_at}"
        ))
    } else if selected {
        wait(format!(
            "❌ selected counter-proof cannot finalize before timeout: nowSec={now}, timeoutSec={timeout}"
        ))
    } else if !awaits_reveal && !caller_is_starter {
        SubmitTime::Ready(None)
    } else {
        wait(format!(
            "❌ disputeFinalize too early: nowSec={now}, timeoutSec={timeout}{}",
            if awaits_reveal {
                ", awaits reveals"
            } else {
                ", starter-unilateral"
            }
        ))
    })
}

/// Reveals never share a batch with a finalization: a chain still before the
/// timeout reverts it, and the reveal is lost with it. Returns how many reveals
/// have to leave first.
fn pending_reveals(state: &mut EntityStateSlice) -> Result<usize, EntityKernelError> {
    crate::cross_j::flush_deferred_hash_ladder_reveals(state, None)?;
    let drafted = state
        .j_batch_state
        .as_ref()
        .map_or(0, |j_state| j_state.batch.hash_ladder_registrations.len());
    Ok(drafted + crate::cross_j::deferred_hash_ladder_reveal_count(state)?)
}

fn final_dispute_proof(
    state: &EntityStateSlice,
    counterparty: &str,
    dispute: &ResidentAccountDisputeView,
    active: &ActiveDispute,
    proof: FinalProof,
) -> Result<FinalDisputeProof, EntityKernelError> {
    let (nonce, proposer_is_left) = proof.rank;
    let commitment = || -> [u8; 32] {
        Keccak256::digest(ethabi::encode(&[
            Token::Uint(U256::from(nonce)),
            Token::Bool(proposer_is_left),
            Token::FixedBytes(proof.body_hash.to_vec()),
        ]))
        .into()
    };
    // The starter commits evidence for one exact newer branch. Another valid
    // newer proof still wins, but gets no starter evidence: positions of one
    // body mean nothing in another.
    let starter_arguments = if !proof.uses_counter {
        active.starter_initial_arguments.clone()
    } else if commitment() == active.starter_counter_commitment {
        active.starter_counter_arguments.clone()
    } else {
        Vec::new()
    };
    let other_arguments = if dispute.owner_is_left == active.started_by_left {
        Vec::new()
    } else {
        own_arguments(state, dispute, counterparty)?
    };
    Ok(FinalDisputeProof {
        counterentity: entity_word(counterparty, KIND)?,
        initial_nonce: U256::from(active.initial_rank.0),
        final_nonce: U256::from(nonce),
        proposer_is_left,
        initial_proofbody_hash: active.initial_hash,
        final_proofbody: proof.body,
        starter_arguments,
        other_arguments,
        sig: proof.hanko,
        started_by_left: active.started_by_left,
        cooperative: false,
        submit_not_before_timestamp: None,
    })
}

pub(crate) fn apply_finalize(
    state: &mut EntityStateSlice,
    tx: DisputeFinalizeEntityTx,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
    outputs: &mut Vec<LocalEntityOutput>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    let counterparty = tx.counterparty_entity_id.as_str();
    note_sent_batch(state, KIND, events);
    let dispute = view(account_views, counterparty);
    let (dispute, mut value) = match admit_finalize(state, counterparty, dispute, mutations)? {
        Ok(admitted) => admitted,
        Err(reason) => {
            status(events, reason);
            return Ok(());
        }
    };
    let active = ActiveDispute::read(&value)?;
    let Some(proof) = select_final_proof(dispute, &active, counterparty, events)? else {
        return Ok(());
    };
    let now = state.timestamp;
    let missing =
        missing_recovery_results(state, counterparty, dispute, &active, &mut value, mutations)?;
    if missing > 0 {
        schedule_deadline(state, counterparty, now + 1_000)?;
        status(
            events,
            format!(
                "⏳ disputeFinalize waiting for {missing} cross-j source result(s) required by the selected proof (nowSec={}, timeoutSec={})",
                now / 1_000,
                active.timeout
            ),
        );
        return Ok(());
    }
    assert_counter_identity(state, dispute, &active, counterparty, &proof)?;
    let submit = submit_time(state, dispute, &active, &proof)?;
    let mut finalization = final_dispute_proof(state, counterparty, dispute, &active, proof)?;
    match submit {
        SubmitTime::Ready(time) => finalization.submit_not_before_timestamp = time,
        SubmitTime::Wait { reason, retry_at } => {
            if let Some(retry_at) = retry_at {
                schedule_deadline(state, counterparty, retry_at)?;
            }
            status(events, reason);
            return Ok(());
        }
    }
    let pending = pending_reveals(state)?;
    if pending > 0 {
        push_broadcast(state, outputs)?;
        let timeout = match active.timeout {
            0 => u64::MAX,
            timeout => timeout.saturating_mul(1_000),
        };
        let trigger_at = if now >= timeout {
            now.saturating_add(1_000)
        } else {
            timeout.min(now.saturating_add(1_000))
        };
        schedule_deadline(state, counterparty, trigger_at)?;
        status(
            events,
            format!(
                "⏳ disputeFinalize deferred: {pending} hashLadderReveal(s) must broadcast first"
            ),
        );
        return Ok(());
    }
    state
        .j_batch_state
        .get_or_insert_with(JBatchState::default)
        .batch
        .dispute_finalizations
        .push(finalization);
    set_object_field(
        &mut value,
        "finalizeQueued",
        Some(CanonicalValue::Bool(true)),
    );
    mutations.push(replace_active(counterparty, dispute, None, value));
    status(
        events,
        format!(
            "⚖️ Dispute finalized vs {} {} - use jBroadcast to commit",
            last4(counterparty),
            parenthesized(tx.description.as_deref()),
        ),
    );
    Ok(())
}
