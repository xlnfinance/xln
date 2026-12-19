//! What a finalized dispute event of the Depository changes
//! (TS `entity/tx/j-events.ts`).

use std::collections::{BTreeMap, BTreeSet};

use ethabi::ethereum_types::U256;
use sha3::{Digest, Keccak256};
use xln_rscore_batch::ResidentAccountDisputeView;
use xln_rscore_engine::{
    AccountDisputeFinality, AccountDisputeStartedFinality, CanonicalValue,
    CounterDisputeRegisteredEvent, DisputeFinalizationEvidence, DisputeFinalizedEvent,
    DisputeStartedEvent, HashLadderRevealRegisteredEvent, TokenId,
};

use super::ingress::{
    JEventContext, MAX_SAFE_INTEGER, hex_word, invalid, number, prefixed_hex, push_status,
    queue_j_broadcast, safe_bigint_u64, safe_i64_u64, set_object_field, suffix,
};
use crate::cross_j::{RevealQueueResult, SourceClaim};
use crate::j_batch::{
    CounterDisputeProof, FinalDisputeProof, JBatch, JBatchError, JBatchState, ProofBody,
    proof_body_hash, scrub_counter_disputes_for_active_start,
    scrub_counter_disputes_for_counterparty, scrub_counter_disputes_superseded_by_observed,
    scrub_dispute_finalizations_for_counterparty, scrub_dispute_starts_for_counterparty,
    scrub_settlement_ops_for_counterparty, scrub_source_registrations_for_counterparty,
    supersede_sent_batch,
};
use crate::local_financial::{
    ActiveDispute, assert_counter_identity, known_payment_reveal_secrets, outranking_counter,
    proof_digest, refresh_dispute_secret_arguments, revealed_secrets, select_final_proof,
    started_exit_swap_arguments, submit_at,
};
use crate::paybook::PaybookChanges;
use crate::{
    AccountEnvelopeMutation, EntityFrameEvent, EntityKernelError, EntityStateSlice, ScheduledHook,
    ScheduledHookKind,
};

/// The Account of a dispute event and whether this Entity sent it. `None` when
/// this Entity keeps no such Account.
fn dispute_account(
    state: &EntityStateSlice,
    sender: &str,
    counterentity: &str,
    views: &BTreeMap<String, ResidentAccountDisputeView>,
) -> Result<Option<(String, bool, ResidentAccountDisputeView)>, EntityKernelError> {
    let owner = state.entity_id.to_ascii_lowercase();
    let sender = sender.to_ascii_lowercase();
    let counterentity = counterentity.to_ascii_lowercase();
    let (counterparty, we_are_sender) = if sender == owner {
        (counterentity, true)
    } else if counterentity == owner {
        (sender, false)
    } else {
        return Ok(None);
    };
    if !state.known_accounts.contains(&counterparty) {
        return Ok(None);
    }
    let view = views
        .get(&counterparty)
        .cloned()
        .ok_or_else(|| invalid(format!("J_DISPUTE_ACCOUNT_VIEW_MISSING:{counterparty}")))?;
    Ok(Some((counterparty, we_are_sender, view)))
}

fn require_event_proof_body(
    event_body: &xln_rscore_engine::ProofBody,
    expected_hash: [u8; 32],
    context: &'static str,
) -> Result<crate::j_batch::ProofBody, EntityKernelError> {
    let event_body = crate::proof_body_from_j_event(event_body)
        .map_err(|error| invalid(format!("{context}:EVENT_PROOFBODY:{error}")))?;
    let event_hash = crate::proof_body_hash(&event_body)
        .map_err(|error| invalid(format!("{context}:EVENT_PROOFBODY_HASH:{error}")))?;
    if event_hash != expected_hash {
        return Err(invalid(format!(
            "{context}:EVENT_PROOFBODY_HASH_MISMATCH:{}:{}",
            prefixed_hex(&expected_hash),
            prefixed_hex(&event_hash)
        )));
    }
    Ok(event_body)
}

fn clause_evaluator(view: &ResidentAccountDisputeView) -> Result<[u8; 20], EntityKernelError> {
    view.clause_evaluator
        .ok_or_else(|| invalid("J_DISPUTE_CLAUSE_EVALUATOR_MISSING"))
}

fn sync_j_batch_nonce(
    state: &mut EntityStateSlice,
    sender: &str,
    batch_nonce: Option<i64>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    if !sender.eq_ignore_ascii_case(&state.entity_id) {
        return Ok(());
    }
    let Some(batch_nonce) = batch_nonce else {
        return Ok(());
    };
    let nonce = safe_i64_u64(batch_nonce, "J_BATCH_EVENT_NONCE_INVALID")?;
    if nonce == 0 {
        return Err(invalid("J_BATCH_EVENT_NONCE_ZERO"));
    }
    let Some(batch) = state.j_batch_state.as_mut() else {
        return Ok(());
    };
    let current = batch.entity_nonce.unwrap_or(0);
    if nonce > current {
        batch.entity_nonce = Some(nonce);
        push_status(
            events,
            format!("↻ Synced J batch nonce from event ({current} → {nonce})"),
        );
    }
    Ok(())
}

/// How many operations the chain made useless, by the batch that held them.
#[derive(Default)]
struct RetiredOps {
    draft: usize,
    sent: usize,
}

impl RetiredOps {
    const fn total(&self) -> usize {
        self.draft + self.sent
    }
}

/// `scrub(batch, sealed)` removes what the chain has overtaken. A sealed batch
/// that held such a row can only revert, so its valid rest is queued again.
fn retire_ops(
    state: &mut EntityStateSlice,
    keep_sent: bool,
    scrub_recovery: bool,
    mut scrub: impl FnMut(&mut JBatch, bool) -> Result<usize, JBatchError>,
) -> Result<RetiredOps, EntityKernelError> {
    let mut retired = RetiredOps::default();
    let Some(j_state) = state.j_batch_state.as_mut() else {
        return Ok(retired);
    };
    let mut scrub = |batch: &mut JBatch, sealed| {
        scrub(batch, sealed).map_err(|error| invalid(error.to_string()))
    };
    retired.draft = scrub(&mut j_state.batch, false)?;
    if scrub_recovery {
        for batch in &mut j_state.recovery_batches {
            retired.draft += scrub(batch, false)?;
        }
        crate::j_batch::prune_empty_recovery_batches(j_state);
    }
    if !keep_sent && let Some(sent) = j_state.sent_batch.as_ref() {
        let mut remainder = sent.batch.clone();
        retired.sent = scrub(&mut remainder, true)?;
        if retired.sent > 0 {
            supersede_sent_batch(j_state, remainder).map_err(|error| invalid(error.to_string()))?;
        }
    }
    Ok(retired)
}

fn sent_batch_owns_finality_ack(
    state: &EntityStateSlice,
    counterparty: [u8; 32],
    initial_hash: [u8; 32],
    batch_nonce: Option<i64>,
) -> bool {
    let Some(nonce) = batch_nonce.and_then(|value| u64::try_from(value).ok()) else {
        return false;
    };
    state.j_batch_state.as_ref().is_some_and(|batch| {
        batch.sent_batch.as_ref().is_some_and(|sent| {
            sent.entity_nonce == nonce
                && sent.batch.dispute_finalizations.iter().any(|row| {
                    row.counterentity == counterparty && row.initial_proofbody_hash == initial_hash
                })
        })
    })
}

/// HTLC preimages in these arguments are public now: settle what they unlock.
fn apply_argument_secrets(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    arguments: &[&[u8]],
    body: &ProofBody,
    view: &ResidentAccountDisputeView,
    block_number: u64,
) -> Result<(), EntityKernelError> {
    for secret in revealed_secrets(arguments, body, clause_evaluator(view)?) {
        let hashlock: [u8; 32] = Keccak256::digest(secret).into();
        context.apply_known_secret(
            state,
            &prefixed_hex(&hashlock),
            &prefixed_hex(&secret),
            block_number,
            false,
        )?;
    }
    Ok(())
}

/// Register the source reveals that this ProofBody makes claimable.
fn queue_source_claims(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    counterparty: &str,
    body: &ProofBody,
    view: &ResidentAccountDisputeView,
) -> Result<(), EntityKernelError> {
    let claims = crate::cross_j::queue_source_hub_claim_registrations(
        state,
        counterparty,
        context.runtime_seed,
        body,
        clause_evaluator(view)?,
    )?;
    for SourceClaim {
        route_id,
        fill_ratio,
        result,
    } in claims
    {
        let message = match result {
            RevealQueueResult::Queued => {
                format!("🌉 Cross-j claim {route_id}: registering source reveal ratio {fill_ratio}")
            }
            RevealQueueResult::Deferred => format!(
                "⏳ Cross-j claim {route_id}: reveal deferred until disputeFinalizations leave the jBatch"
            ),
            RevealQueueResult::AlreadyQueued | RevealQueueResult::WindowExpired => continue,
        };
        queue_j_broadcast(state, &mut context.outputs)?;
        push_status(&mut context.events, message);
    }
    Ok(())
}

fn dispute_started_active_value(
    event: &xln_rscore_engine::DisputeStartedEvent,
    view: &xln_rscore_batch::ResidentAccountDisputeView,
    we_are_starter: bool,
    initial_hash: [u8; 32],
    initial_nonce: u64,
) -> Result<CanonicalValue, EntityKernelError> {
    let started_by_left = if we_are_starter {
        view.owner_is_left
    } else {
        !view.owner_is_left
    };
    let mut fields = vec![
        (
            "startedByLeft".into(),
            CanonicalValue::Bool(started_by_left),
        ),
        (
            "initialProofbodyHash".into(),
            CanonicalValue::String(prefixed_hex(&initial_hash)),
        ),
        (
            "initialNonce".into(),
            number(initial_nonce, "J_EVENT_DISPUTE_INITIAL_NONCE")?,
        ),
        (
            "initialProposerIsLeft".into(),
            CanonicalValue::Bool(event.proposer_is_left),
        ),
        (
            "disputeTimeout".into(),
            number(event.dispute_timeout, "J_EVENT_DISPUTE_TIMEOUT")?,
        ),
        (
            "disputeStartTimestamp".into(),
            number(
                event.dispute_start_timestamp,
                "J_EVENT_DISPUTE_START_TIMESTAMP",
            )?,
        ),
        (
            "jNonce".into(),
            number(initial_nonce, "J_EVENT_DISPUTE_J_NONCE")?,
        ),
        (
            "starterInitialArguments".into(),
            CanonicalValue::String(prefixed_hex(&event.starter_initial_arguments)),
        ),
        (
            "starterCounterArguments".into(),
            CanonicalValue::String(prefixed_hex(&event.starter_counter_arguments)),
        ),
        (
            "starterCounterProofCommitment".into(),
            CanonicalValue::String(prefixed_hex(&event.starter_counter_proof_commitment)),
        ),
        ("observedOnChain".into(), CanonicalValue::Bool(true)),
        (
            "observedBlockNumber".into(),
            number(
                event
                    .metadata
                    .block_number
                    .expect("validated event block number"),
                "J_EVENT_BLOCK",
            )?,
        ),
    ];
    if let Some(batch_nonce) = event.batch_nonce {
        fields.push((
            "batchNonce".into(),
            number(
                safe_i64_u64(batch_nonce, "J_EVENT_BATCH_NONCE")?,
                "J_EVENT_BATCH_NONCE",
            )?,
        ));
    }
    if let Some(recovery) = view
        .dispute_prepare
        .as_ref()
        .and_then(|value| value.field("crossJurisdictionRecovery"))
    {
        fields.push(("crossJurisdictionRecovery".into(), recovery.clone()));
    }
    fields.push(("finalizeQueued".into(), CanonicalValue::Bool(false)));
    Ok(CanonicalValue::Object(fields))
}

/// One counter proof per Account waits in the draft: the highest one.
fn add_counter_dispute(
    j_state: &mut JBatchState,
    counterparty: &str,
    candidate: CounterDisputeProof,
) -> Result<(), EntityKernelError> {
    let hash = |body: &ProofBody| {
        proof_body_hash(body)
            .map_err(|error| invalid(format!("J_COUNTER_DISPUTE_PROOFBODY_HASH:{error}")))
    };
    let rank = |row: &CounterDisputeProof| (row.counter_nonce, row.proposer_is_left);
    let rows = &mut j_state.batch.counter_disputes;
    if let Some(existing) = rows
        .iter_mut()
        .find(|row| row.counterentity == candidate.counterentity)
    {
        if existing.initial_nonce != candidate.initial_nonce
            || existing.initial_proofbody_hash != candidate.initial_proofbody_hash
        {
            return Err(invalid(format!(
                "J_COUNTER_DISPUTE_INITIAL_BINDING_CONFLICT:{counterparty}"
            )));
        }
        if rank(&candidate) < rank(existing) {
            return Err(invalid(format!(
                "J_COUNTER_DISPUTE_NONCE_REGRESSION:{counterparty}"
            )));
        }
        if rank(&candidate) > rank(existing) {
            *existing = candidate;
        } else if hash(&candidate.counter_proofbody)? != hash(&existing.counter_proofbody)? {
            return Err(invalid(format!(
                "J_COUNTER_DISPUTE_HASH_CONFLICT:{counterparty}:{}",
                candidate.counter_nonce
            )));
        }
    } else {
        rows.push(candidate);
    }
    j_state.note_draft_work();
    if j_state.sent_batch.is_some() {
        j_state.auto_broadcast_draft = true;
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CounterAnswer {
    None,
    Queued,
    Missed,
}

/// The peer started with an older state although it signed a newer one with
/// Payments or Pulls: that one must be registered before the dispute timeout.
fn queue_selected_counter_proof(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    counterparty: &str,
    view: &ResidentAccountDisputeView,
    active: &ActiveDispute,
) -> Result<CounterAnswer, EntityKernelError> {
    if outranking_counter(view, active).is_none() {
        return Ok(CounterAnswer::None);
    }
    let Some(proof) = select_final_proof(view, active, counterparty, &mut context.events)? else {
        return Ok(CounterAnswer::None);
    };
    if crate::cross_j::proof_body_reveal_deadline(&proof.body, clause_evaluator(view)?)?.is_none() {
        return Ok(CounterAnswer::None);
    }
    assert_counter_identity(state, view, active, counterparty, &proof)?;
    let (nonce, proposer_is_left) = proof.rank;
    if state.timestamp / 1_000 >= active.timeout {
        // A missed response period is an economic outcome, not a reason to refuse
        // the certified event.
        push_status(
            &mut context.events,
            format!("❌ Counter-proof {nonce} missed T={}", active.timeout),
        );
        return Ok(CounterAnswer::Missed);
    }
    add_counter_dispute(
        state.j_batch_state.get_or_insert_with(Default::default),
        counterparty,
        CounterDisputeProof {
            counterentity: hex_word(counterparty, "J_COUNTER_DISPUTE_COUNTERPARTY")?,
            initial_nonce: U256::from(active.initial_rank.0),
            initial_proofbody_hash: active.initial_hash,
            counter_nonce: U256::from(nonce),
            proposer_is_left,
            counter_proofbody: proof.body.clone(),
            sig: proof.hanko,
        },
    )?;
    queue_source_claims(state, context, counterparty, &proof.body, view)?;
    push_status(
        &mut context.events,
        format!("🛡️ Locked newer state N{nonce} before dispute T"),
    );
    Ok(CounterAnswer::Queued)
}

struct StartedProposalExit<'a> {
    counterparty: &'a str,
    view: &'a ResidentAccountDisputeView,
    active: &'a ActiveDispute,
    event: &'a DisputeStartedEvent,
    body: &'a ProofBody,
    outranked: bool,
}

/// The event holds the exact started body. The freeze drops a pending frame of
/// ours, and an answer can still miss T behind another batch, so this exit must
/// be queued now or a silent peer strands us. `outranked`: we hold a newer state,
/// so accepting the started body before T would give away the difference.
fn queue_started_proposal_exit(
    state: &mut EntityStateSlice,
    paybook: &PaybookChanges,
    exit: StartedProposalExit<'_>,
) -> Result<(), EntityKernelError> {
    let StartedProposalExit {
        counterparty,
        view,
        active,
        event,
        body,
        outranked,
    } = exit;
    let selected = match view.pending_dispute.as_ref() {
        Some(pending)
            if (pending.nonce, pending.proposer_is_left) == active.initial_rank
                && pending.proof_body_hash == active.initial_hash =>
        {
            pending.hash
                == proof_digest(
                    state,
                    view,
                    counterparty,
                    active.initial_rank,
                    &active.initial_hash,
                    &body.watch_seed,
                )?
        }
        _ => false,
    };
    if !selected && !outranked {
        return Ok(());
    }
    let we_are_starter = view.owner_is_left == active.started_by_left;
    let (submit_at, awaits_reveal) = submit_at(view, active, body)?;
    let other_arguments = if we_are_starter {
        Vec::new()
    } else {
        let evaluator = clause_evaluator(view)?;
        let swap_args = started_exit_swap_arguments(body, view, evaluator, selected)?;
        refresh_dispute_secret_arguments(body, &swap_args, state, paybook, counterparty, evaluator)?
    };
    let (nonce, proposer_is_left) = active.initial_rank;
    state
        .j_batch_state
        .get_or_insert_with(Default::default)
        .batch
        .dispute_finalizations
        .push(FinalDisputeProof {
            counterentity: hex_word(counterparty, "J_EVENT_DISPUTE_COUNTERPARTY")?,
            initial_nonce: U256::from(nonce),
            final_nonce: U256::from(nonce),
            proposer_is_left,
            initial_proofbody_hash: active.initial_hash,
            final_proofbody: body.clone(),
            starter_arguments: event.starter_initial_arguments.clone(),
            other_arguments,
            sig: Vec::new(),
            started_by_left: active.started_by_left,
            cooperative: false,
            submit_not_before_timestamp: (awaits_reveal || we_are_starter || outranked)
                .then_some(submit_at),
        });
    Ok(())
}

/// An authenticated old proof is a legal start, not corruption of our newer
/// state: its body is bound to the certified event only.
fn started_body(event: &DisputeStartedEvent) -> Result<ProofBody, EntityKernelError> {
    let hash = hex_word(&event.proofbody_hash, "J_EVENT_DISPUTE_PROOFBODY_HASH")?;
    let body = require_event_proof_body(&event.initial_proofbody, hash, "jEvent.disputeStarted")?;
    let timeout = event
        .dispute_start_timestamp
        .checked_add(event.left_response_seconds)
        .and_then(|value| value.checked_add(event.right_response_seconds))
        .ok_or_else(|| invalid("J_EVENT_DISPUTE_CLOCK_OVERFLOW"))?;
    if body.watch_seed != event.watch_seed
        || u64::from(body.left_response_seconds) != event.left_response_seconds
        || u64::from(body.right_response_seconds) != event.right_response_seconds
        || event.dispute_start_timestamp == 0
        || event.dispute_timeout != timeout
    {
        return Err(invalid(format!(
            "ACCOUNT_DISPUTE_CLOCK_MISMATCH:{}:{}:{}:{}",
            event.dispute_start_timestamp,
            event.dispute_timeout,
            event.left_response_seconds,
            event.right_response_seconds
        )));
    }
    Ok(body)
}

pub(super) fn apply_dispute_started(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    event: &DisputeStartedEvent,
) -> Result<(), EntityKernelError> {
    let Some((counterparty, we_are_starter, view)) =
        dispute_account(state, &event.sender, &event.counterentity, &context.views)?
    else {
        return Ok(());
    };
    let body = started_body(event)?;
    let nonce = safe_bigint_u64(&event.nonce, "J_EVENT_DISPUTE_NONCE_INVALID")?;
    let hash = hex_word(&event.proofbody_hash, "J_EVENT_DISPUTE_PROOFBODY_HASH")?;
    let mut value = dispute_started_active_value(event, &view, we_are_starter, hash, nonce)?;
    let active = ActiveDispute::read(&value)?;
    sync_j_batch_nonce(state, &event.sender, event.batch_nonce, &mut context.events)?;
    let removed = retire_started_ops(state, context, &counterparty, hash, we_are_starter)?;
    let answer = queue_selected_counter_proof(state, context, &counterparty, &view, &active)?;
    let block_number = event
        .metadata
        .block_number
        .expect("validated event block number");
    apply_argument_secrets(
        state,
        context,
        &[
            &event.starter_initial_arguments,
            &event.starter_counter_arguments,
        ],
        &body,
        &view,
        block_number,
    )?;
    queue_started_proposal_exit(
        state,
        context.paybook,
        StartedProposalExit {
            counterparty: &counterparty,
            view: &view,
            active: &active,
            event,
            body: &body,
            outranked: answer != CounterAnswer::None,
        },
    )?;
    let flushed = crate::cross_j::flush_deferred_hash_ladder_reveals(state, None)?;
    // Ask once after retirements, counter proofs and reveals have all run.
    if removed > 0 || flushed > 0 || answer == CounterAnswer::Queued {
        queue_j_broadcast(state, &mut context.outputs)?;
    }
    queue_known_payment_reveals(
        state,
        context,
        &counterparty,
        &body,
        clause_evaluator(&view)?,
    )?;
    if !we_are_starter {
        crate::local_financial::remove_resting_orders(
            state,
            &counterparty,
            &view,
            &mut context.outputs,
            &mut context.events,
            &mut context.orderbook_deltas,
        )?;
    }
    if answer != CounterAnswer::Queued {
        if !we_are_starter {
            let current = value.field("crossJurisdictionRecovery");
            if let Some(recovery) =
                crate::cross_j::target_recovery_value(state, &counterparty, &view, current)?
            {
                set_object_field(&mut value, "crossJurisdictionRecovery", recovery)?;
            }
        }
        // While a counter proof replaces it, the body the peer started with must
        // not be claimed.
        queue_source_claims(state, context, &counterparty, &body, &view)?;
    }
    context.mutate(
        &counterparty,
        AccountEnvelopeMutation::ApplyDisputeStarted(AccountDisputeStartedFinality {
            active_dispute: value,
            j_nonce: nonce,
        }),
    );
    let fanout = crate::cross_j::queue_sibling_dispute_fanout(
        state,
        &counterparty,
        block_number,
        &mut context.events,
    )?;
    context.outputs.extend(fanout);
    push_status(
        &mut context.events,
        format!(
            "⚔️ DISPUTE {} with {}, timeout: unix {}",
            if we_are_starter { "STARTED" } else { "vs us" },
            suffix(&counterparty, 4),
            event.dispute_timeout
        ),
    );
    arm_dispute_deadline(state, &counterparty, if we_are_starter { 1 } else { 5_000 })
}

fn queue_known_payment_reveals(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    counterparty: &str,
    body: &ProofBody,
    evaluator: [u8; 20],
) -> Result<(), EntityKernelError> {
    let secrets = known_payment_reveal_secrets(
        body,
        state,
        context.paybook,
        counterparty,
        evaluator,
        state.timestamp / 1_000,
    )?;
    if secrets.is_empty() {
        return Ok(());
    }
    let j_state = state.j_batch_state.get_or_insert_with(Default::default);
    let before = j_state.batch.reveal_secrets.len();
    for secret in secrets {
        j_state.add_secret_reveal(evaluator, secret);
    }
    let added = j_state.batch.reveal_secrets.len() - before;
    if added > 0 {
        queue_j_broadcast(state, &mut context.outputs)?;
        push_status(
            &mut context.events,
            format!(
                "🔓 Queued {added} immediate payment reveal(s) for disputed {}",
                suffix(counterparty, 4)
            ),
        );
    }
    Ok(())
}

fn retire_started_ops(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    counterparty: &str,
    initial_hash: [u8; 32],
    we_are_starter: bool,
) -> Result<usize, EntityKernelError> {
    let owner = hex_word(&state.entity_id, "J_EVENT_DISPUTE_OWNER")?;
    let peer = hex_word(counterparty, "J_EVENT_DISPUTE_COUNTERPARTY")?;
    // Our own matching batch waits for HankoBatchProcessed; any other start of
    // this Account now fails E6.
    let is_our_start = we_are_starter
        && state
            .j_batch_state
            .as_ref()
            .and_then(|j_state| j_state.sent_batch.as_ref())
            .is_some_and(|sent| {
                sent.batch
                    .dispute_starts
                    .iter()
                    .any(|row| row.counterentity == peer && row.proofbody_hash == initial_hash)
            });
    let known_accounts = state.known_accounts.clone();
    let mut dropped_deposits = Vec::new();
    let retired = retire_ops(state, is_our_start, true, |batch, _| {
        Ok(scrub_dispute_starts_for_counterparty(batch, &peer)
            + scrub_counter_disputes_for_active_start(batch, &peer, &initial_hash)
            + scrub_settlement_ops_for_counterparty(
                batch,
                owner,
                peer,
                None,
                true,
                |entity, token_id| {
                    let account = prefixed_hex(&entity);
                    if known_accounts.contains(&account) {
                        dropped_deposits.push((account, token_id));
                    }
                },
            ))
    })?;
    for (account, token_id) in dropped_deposits {
        let (acc, mutation) = crate::j_batch::recovery::release_submitted(account, token_id);
        context.mutate(&acc, mutation);
    }
    if retired.total() > 0 {
        push_status(
            &mut context.events,
            format!(
                "🧹 Removed {} stale dispute-start op(s) for {}",
                retired.total(),
                suffix(counterparty, 4)
            ),
        );
    }
    Ok(retired.sent)
}

fn arm_dispute_deadline(
    state: &mut EntityStateSlice,
    counterparty: &str,
    delay_ms: u64,
) -> Result<(), EntityKernelError> {
    let Some(crontab) = state.crontab.as_mut() else {
        return Ok(());
    };
    let trigger_at = state
        .timestamp
        .checked_add(delay_ms)
        .ok_or_else(|| invalid("DISPUTE_DEADLINE_OVERFLOW"))?;
    crate::schedule_hook(
        crontab,
        ScheduledHook {
            id: format!("dispute-deadline:{counterparty}"),
            trigger_at,
            kind: ScheduledHookKind::DisputeDeadline {
                account_id: counterparty.to_owned(),
            },
        },
    )
}

/// The chain only moves to a higher counter proof.
fn assert_counter_progress(
    active: &CanonicalValue,
    nonce: u64,
    event: &CounterDisputeRegisteredEvent,
) -> Result<(), EntityKernelError> {
    let initial_nonce = active
        .u64_field("initialNonce")
        .ok_or_else(|| invalid("COUNTER_DISPUTE_INITIAL_NONCE_MISSING"))?;
    let initial_role = active
        .bool_field("initialProposerIsLeft")
        .ok_or_else(|| invalid("COUNTER_DISPUTE_INITIAL_ROLE_MISSING"))?;
    if (nonce, event.proposer_is_left) <= (initial_nonce, initial_role) {
        return Err(invalid(format!(
            "COUNTER_DISPUTE_NONCE_STALE:{nonce}:{initial_nonce}"
        )));
    }
    let Some(selected_nonce) = active.u64_field("selectedCounterNonce") else {
        return Ok(());
    };
    let selected_role = active
        .bool_field("selectedCounterProposerIsLeft")
        .ok_or_else(|| invalid("COUNTER_DISPUTE_SELECTED_ROLE_MISSING"))?;
    let selected_hash = active
        .text_field("selectedCounterProofbodyHash")
        .ok_or_else(|| invalid("COUNTER_DISPUTE_SELECTED_HASH_MISSING"))?;
    if nonce < selected_nonce {
        return Err(invalid(format!(
            "COUNTER_DISPUTE_NONCE_REGRESSION:{nonce}:{selected_nonce}"
        )));
    }
    if nonce > selected_nonce {
        return Ok(());
    }
    if event.proposer_is_left == selected_role {
        if !selected_hash.eq_ignore_ascii_case(&prefixed_hex(&event.proofbody_hash)) {
            return Err(invalid(format!("COUNTER_DISPUTE_HASH_CONFLICT:{nonce}")));
        }
    } else if !event.proposer_is_left {
        return Err(invalid(format!("COUNTER_DISPUTE_ROLE_REGRESSION:{nonce}")));
    }
    Ok(())
}

pub(super) fn apply_counter_dispute_registered(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    event: &CounterDisputeRegisteredEvent,
) -> Result<(), EntityKernelError> {
    let Some((counterparty, _, view)) =
        dispute_account(state, &event.sender, &event.counterentity, &context.views)?
    else {
        return Ok(());
    };
    // The counter body is the peer's signed state, which need not be our
    // committed one (our unACKed frame). Bind it to the certified event only,
    // as DisputeStarted does (TS selectObservedCounterDispute).
    let body = require_event_proof_body(
        &event.counter_proofbody,
        event.proofbody_hash,
        "jEvent.counterDisputeRegistered",
    )?;
    let nonce = safe_i64_u64(event.nonce, "COUNTER_DISPUTE_NONCE_INVALID")?;
    let mut active = view.active_dispute.clone().ok_or_else(|| {
        invalid(format!(
            "COUNTER_DISPUTE_ACTIVE_ACCOUNT_MISSING:{counterparty}"
        ))
    })?;
    assert_counter_progress(&active, nonce, event)?;
    for (name, value) in [
        (
            "selectedCounterNonce",
            number(nonce, "COUNTER_DISPUTE_NONCE")?,
        ),
        (
            "selectedCounterProofbodyHash",
            CanonicalValue::String(prefixed_hex(&event.proofbody_hash)),
        ),
        (
            "selectedCounterProposerIsLeft",
            CanonicalValue::Bool(event.proposer_is_left),
        ),
    ] {
        set_object_field(&mut active, name, value)?;
    }
    let current = active.field("crossJurisdictionRecovery").cloned();
    match crate::cross_j::target_recovery_value(state, &counterparty, &view, current.as_ref())? {
        Some(recovery) => set_object_field(&mut active, "crossJurisdictionRecovery", recovery)?,
        None => {
            if let CanonicalValue::Object(fields) = &mut active {
                fields.retain(|(name, _)| name != "crossJurisdictionRecovery");
            }
        }
    }
    let starter_arguments = ActiveDispute::read(&active)?.starter_counter_arguments;
    context.mutate(
        &counterparty,
        AccountEnvelopeMutation::ReplaceDisputeLifecycle {
            status: view.status.clone(),
            dispute_prepare: view.dispute_prepare.clone(),
            active_dispute: Some(active),
        },
    );
    let block_number = event
        .metadata
        .block_number
        .expect("validated event block number");
    apply_argument_secrets(
        state,
        context,
        &[&starter_arguments],
        &body,
        &view,
        block_number,
    )?;
    queue_known_payment_reveals(
        state,
        context,
        &counterparty,
        &body,
        clause_evaluator(&view)?,
    )?;
    queue_source_claims(state, context, &counterparty, &body, &view)?;
    let peer = hex_word(&counterparty, "COUNTER_DISPUTE_COUNTERPARTY")?;
    let retired = retire_ops(state, false, false, |batch, sealed| {
        scrub_counter_disputes_superseded_by_observed(
            batch,
            &peer,
            nonce,
            event.proposer_is_left,
            &event.proofbody_hash,
            sealed,
        )
    })?;
    if retired.sent > 0 {
        queue_j_broadcast(state, &mut context.outputs)?;
    }
    let finalize_queued = view
        .active_dispute
        .as_ref()
        .and_then(|value| value.bool_field("finalizeQueued"))
        .unwrap_or(false);
    if !finalize_queued || retired.total() > 0 {
        arm_dispute_deadline(state, &counterparty, 1)?;
    }
    if retired.total() > 0 {
        push_status(
            &mut context.events,
            format!(
                "🧹 Retired {} superseded counter-proof operation(s)",
                retired.total()
            ),
        );
    }
    push_status(
        &mut context.events,
        format!(
            "🛡️ Counter-proof N{nonce} locked for {}",
            suffix(&counterparty, 4)
        ),
    );
    Ok(())
}

/// The nonce of the state that settled. Solidity takes a selected or signed
/// proof by its full (nonce, role, body) identity, so an empty signature alone
/// does not mean the initial proof.
fn settled_nonce(
    event: &DisputeFinalizedEvent,
    evidence: &DisputeFinalizationEvidence,
    active: Option<&CanonicalValue>,
    initial_nonce: u64,
) -> Result<u64, EntityKernelError> {
    let final_nonce = evidence
        .final_nonce
        .parse::<u64>()
        .ok()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid("J_EVENT_DISPUTE_FINAL_NONCE_INVALID"))?;
    let matches_selected = active.is_some_and(|active| {
        active.u64_field("selectedCounterNonce") == Some(final_nonce)
            && active.bool_field("selectedCounterProposerIsLeft") == Some(evidence.proposer_is_left)
            && active
                .text_field("selectedCounterProofbodyHash")
                .is_some_and(|hash| hash.eq_ignore_ascii_case(&event.final_proofbody_hash))
    });
    let exact_initial_unilateral = matches!(evidence.sig.as_str(), "" | "0x")
        && !matches_selected
        && final_nonce == initial_nonce
        && active.and_then(|active| active.bool_field("initialProposerIsLeft"))
            == Some(evidence.proposer_is_left)
        && event
            .final_proofbody_hash
            .eq_ignore_ascii_case(&event.initial_proofbody_hash);
    Ok(if exact_initial_unilateral {
        initial_nonce
    } else {
        final_nonce
    })
}

fn finalization_evidence<'a>(
    event: &DisputeFinalizedEvent,
    evidence: &'a [DisputeFinalizationEvidence],
) -> Result<&'a DisputeFinalizationEvidence, EntityKernelError> {
    let mut rows = evidence.iter().filter(|row| {
        row.sender.eq_ignore_ascii_case(&event.sender)
            && row.counterentity.eq_ignore_ascii_case(&event.counterentity)
            && row.initial_nonce == event.initial_nonce.to_string()
            && row
                .initial_proofbody_hash
                .eq_ignore_ascii_case(&event.initial_proofbody_hash)
            && row
                .final_proofbody_hash
                .eq_ignore_ascii_case(&event.final_proofbody_hash)
    });
    let primary = rows
        .next()
        .ok_or_else(|| invalid("J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_MISSING"))?;
    if rows.next().is_some() {
        return Err(invalid("J_EVENT_DISPUTE_FINALIZATION_EVIDENCE_AMBIGUOUS"));
    }
    Ok(primary)
}

fn finalized_token_ids(body: &ProofBody) -> Result<Vec<TokenId>, EntityKernelError> {
    body.token_ids
        .iter()
        .map(|value| {
            if *value > U256::from(u32::MAX) {
                return Err(invalid("J_EVENT_DISPUTE_FINAL_TOKEN_ID_INVALID"));
            }
            TokenId::new(value.low_u32()).map_err(|error| invalid(error.to_string()))
        })
        .collect()
}

pub(super) fn apply_dispute_finalized(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    authority: Option<&crate::EntityFrameAuthority>,
    event: &DisputeFinalizedEvent,
    evidence: &[DisputeFinalizationEvidence],
) -> Result<(), EntityKernelError> {
    let Some((counterparty, we_are_finalizer, view)) =
        dispute_account(state, &event.sender, &event.counterentity, &context.views)?
    else {
        return Ok(());
    };
    // The winning body may be older or newer than our committed state;
    // finality reconciles either (TS applyDisputeFinalized).
    let body = require_event_proof_body(
        &event.final_proofbody,
        hex_word(
            &event.final_proofbody_hash,
            "J_EVENT_DISPUTE_FINAL_PROOFBODY_HASH",
        )?,
        "jEvent.disputeFinalized",
    )?;
    let initial_nonce = safe_bigint_u64(
        &event.initial_nonce,
        "J_EVENT_DISPUTE_INITIAL_NONCE_INVALID",
    )?;
    let primary = finalization_evidence(event, evidence)?;
    let settled = settled_nonce(event, primary, view.active_dispute.as_ref(), initial_nonce)?;
    // Mirror of Depository._disputeFinalizeInternal: finalization moves the Account
    // nonce to the next dispute epoch base (ACCOUNT_NONCE_EPOCH_BITS = 40), saturating
    // at the safe bound, so no proof signed before it can open another dispute.
    let event_j_nonce = (((settled >> 40) + 1) << 40).min(MAX_SAFE_INTEGER);
    // TS observes the submitting Entity's batch nonce before applying Account
    // finality. The emitted status order is protocol-visible in EntityFrame;
    // moving this below finality changes the frame hash even when state agrees.
    sync_j_batch_nonce(state, &event.sender, event.batch_nonce, &mut context.events)?;
    crate::lendbook::servicing::retire_disputed(
        state,
        &counterparty,
        view.owner_is_left,
        &view.lending_claims,
    )?;
    let arguments = |value: &str| {
        xln_rscore_protocol::hex_util::decode_hex_bytes_ascii(value).unwrap_or_default()
    };
    apply_argument_secrets(
        state,
        context,
        &[
            &arguments(&primary.left_arguments),
            &arguments(&primary.right_arguments),
        ],
        &body,
        &view,
        event
            .metadata
            .block_number
            .expect("validated event block number"),
    )?;
    context.mutate(
        &counterparty,
        AccountEnvelopeMutation::ApplyDisputeFinality(AccountDisputeFinality {
            finalized_j_nonce: view.j_nonce.max(event_j_nonce),
            finalized_token_ids: finalized_token_ids(&body)?,
        }),
    );
    invalidate_settlement_intent(state, context, &counterparty, &view)?;
    if view.active_dispute.is_some() {
        if let Some(crontab) = state.crontab.as_mut() {
            crate::cancel_hook(crontab, &format!("dispute-deadline:{counterparty}"))?;
        }
        push_status(
            &mut context.events,
            format!(
                "✅ DISPUTE FINALIZED with {} (nonce {initial_nonce})",
                suffix(&counterparty, 4)
            ),
        );
    }
    crate::cross_j::terminalize_finalized_routes(
        state,
        &counterparty,
        authority,
        &body,
        &view,
        &mut context.events,
    )?;
    retire_finalized_ops(
        state,
        context,
        &counterparty,
        event,
        we_are_finalizer,
        view.j_nonce.max(event_j_nonce),
    )
}

/// A settlement drafted or signed before the dispute cannot be used after it.
fn invalidate_settlement_intent(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    counterparty: &str,
    view: &ResidentAccountDisputeView,
) -> Result<(), EntityKernelError> {
    let removed_deferred = state
        .deferred_account_proposals
        .as_mut()
        .map(|rows| rows.remove(counterparty))
        .transpose()?
        .flatten()
        .is_some();
    if removed_deferred || view.settlement_workspace || view.queued_settlement {
        push_status(
            &mut context.events,
            format!(
                "🧹 Invalidated stale settlement intent after dispute finality with {}",
                suffix(counterparty, 4)
            ),
        );
    }
    Ok(())
}

fn retire_finalized_ops(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    counterparty: &str,
    event: &DisputeFinalizedEvent,
    we_are_finalizer: bool,
    post_epoch_nonce: u64,
) -> Result<(), EntityKernelError> {
    let owner = hex_word(&state.entity_id, "J_EVENT_DISPUTE_OWNER")?;
    let peer = hex_word(counterparty, "J_EVENT_DISPUTE_COUNTERPARTY")?;
    let initial_hash = hex_word(
        &event.initial_proofbody_hash,
        "J_EVENT_DISPUTE_INITIAL_PROOFBODY_HASH",
    )?;
    let own_batch_will_ack = we_are_finalizer
        && sent_batch_owns_finality_ack(state, peer, initial_hash, event.batch_nonce);
    let retired = retire_ops(state, own_batch_will_ack, true, |batch, _| {
        Ok(scrub_dispute_finalizations_for_counterparty(batch, &peer)
            + scrub_counter_disputes_for_counterparty(batch, &peer)
            + scrub_source_registrations_for_counterparty(batch, &peer)
            + scrub_settlement_ops_for_counterparty(
                batch,
                owner,
                peer,
                Some(post_epoch_nonce),
                false,
                |_, _| {},
            ))
    })?;
    if retired.total() == 0 {
        return Ok(());
    }
    if retired.sent > 0 {
        queue_j_broadcast(state, &mut context.outputs)?;
    }
    push_status(
        &mut context.events,
        format!(
            "🧹 Removed {} stale dispute-finalize op(s) for {}",
            retired.total(),
            suffix(counterparty, 4)
        ),
    );
    Ok(())
}

fn apply_hash_ladder_recovery_result(
    state: &EntityStateSlice,
    context: &mut JEventContext<'_>,
    event: &HashLadderRevealRegisteredEvent,
    matching_pull_ids: &[String],
) -> Result<(), EntityKernelError> {
    if !event.entity.eq_ignore_ascii_case(&state.entity_id) || matching_pull_ids.is_empty() {
        return Ok(());
    }
    let account_id = event.counterparty_entity.to_ascii_lowercase();
    let Some(view) = context.views.get(&account_id).cloned() else {
        return Ok(());
    };
    let Some(mut active) = view.active_dispute.clone() else {
        return Ok(());
    };
    let Some(mut recovery) = active.field("crossJurisdictionRecovery").cloned() else {
        return Ok(());
    };
    let required = match recovery.field("requiredPullIds") {
        Some(CanonicalValue::Array(values)) => values,
        _ => return Err(invalid("HASH_LADDER_RECOVERY_REQUIRED_PULL_IDS_INVALID")),
    };
    let matching = matching_pull_ids.iter().collect::<BTreeSet<_>>();
    let mut results = match recovery.field("resultsByPullId") {
        Some(CanonicalValue::Object(fields)) => fields.clone(),
        _ => return Err(invalid("HASH_LADDER_RECOVERY_RESULTS_INVALID")),
    };
    let mut dirty = false;
    for value in required {
        let CanonicalValue::String(pull_id) = value else {
            return Err(invalid("HASH_LADDER_RECOVERY_PULL_ID_INVALID"));
        };
        if matching.contains(pull_id) && !results.iter().any(|(existing, _)| existing == pull_id) {
            results.push((
                pull_id.clone(),
                CanonicalValue::String(event.fill_ratio.to_string()),
            ));
            dirty = true;
        }
    }
    if !dirty {
        return Ok(());
    }
    set_object_field(
        &mut recovery,
        "resultsByPullId",
        CanonicalValue::Object(results),
    )?;
    set_object_field(&mut active, "crossJurisdictionRecovery", recovery)?;
    context.mutate(
        &account_id,
        AccountEnvelopeMutation::ReplaceDisputeLifecycle {
            status: view.status,
            dispute_prepare: view.dispute_prepare,
            active_dispute: Some(active),
        },
    );
    Ok(())
}

pub(super) fn apply_hash_ladder_reveal_registered(
    state: &mut EntityStateSlice,
    context: &mut JEventContext<'_>,
    event: &HashLadderRevealRegisteredEvent,
) -> Result<(), EntityKernelError> {
    let applied = crate::cross_j::apply_hash_ladder_reveal_registered(state, event)?;
    apply_hash_ladder_recovery_result(state, context, event, &applied.matching_recovery_pull_ids)?;
    if applied.port_lane_count > 0 {
        push_status(
            &mut context.events,
            format!(
                "🌉 Cross-j reveal observed: porting ratio {} to {} target lane(s)",
                event.fill_ratio, applied.port_lane_count
            ),
        );
    }
    context.outputs.extend(applied.outputs);
    Ok(())
}

#[cfg(test)]
pub(super) mod tests;
