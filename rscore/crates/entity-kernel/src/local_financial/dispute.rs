use std::collections::BTreeMap;

use ethabi::ethereum_types::U256;
use sha3::{Digest, Keccak256};
use xln_rscore_batch::ResidentAccountDisputeView;
use xln_rscore_protocol::hex_util::{decode_canonical_hex_bytes, encode_hex_prefixed as hex};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use crate::cross_j::{DisputeBookRemovalPlan, RevealQueueResult, plan_dispute_book_removal};
use crate::j_batch::{
    InitialDisputeProof, JBatch, JBatchState, ProofBody, proof_body_from_engine, proof_body_hash,
};
use crate::swapbook::SameJOutputDelta;
use crate::{
    EntityFrameEvent, EntityKernelError, EntityStateSlice, EntityTxKind, LocalEntityOutput,
};

use super::dispute_arguments::{
    MAX_ARGUMENT_BYTES, arguments_after_own_proposal, own_arguments, sanitized,
};
use super::types::{
    AccountEnvelopeMutation, DisputeStartEntityTx, LocalAccountFinancialView,
    PrepareDisputeEntityTx,
};

#[path = "dispute/deadline.rs"]
mod deadline;
#[path = "dispute/finalize.rs"]
mod finalize;
pub(crate) use deadline::closes_at_once;
pub(super) use finalize::apply_finalize;
pub(crate) use finalize::{
    ActiveDispute, assert_counter_identity, outranking_counter, select_final_proof, submit_at,
};

const ZERO_WORD: [u8; 32] = [0; 32];
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn invalid(kind: &'static str, detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local(kind, detail.into())
}

fn number(value: u64, kind: &'static str) -> Result<CanonicalValue, EntityKernelError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| invalid(kind, "SAFE_NUMBER"))
}

fn bytes(
    value: &str,
    kind: &'static str,
    field: &'static str,
) -> Result<Vec<u8>, EntityKernelError> {
    decode_canonical_hex_bytes(value).ok_or_else(|| invalid(kind, field))
}

pub(super) fn word(
    value: &str,
    kind: &'static str,
    field: &'static str,
) -> Result<[u8; 32], EntityKernelError> {
    let bytes = bytes(value, kind, field)?;
    bytes.try_into().map_err(|_| invalid(kind, field))
}

fn entity_word(value: &str, kind: &'static str) -> Result<[u8; 32], EntityKernelError> {
    word(value, kind, "COUNTERPARTY_ENTITY_ID")
}

fn object<'a>(
    value: &'a CanonicalValue,
    kind: &'static str,
    field: &'static str,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    match value {
        CanonicalValue::Object(_) => Ok(value),
        _ => Err(invalid(kind, field)),
    }
}

fn status(events: &mut Vec<EntityFrameEvent>, message: impl Into<String>) {
    events.push(EntityFrameEvent::Status {
        message: message.into(),
    });
}

fn view<'a>(
    account_views: &'a BTreeMap<String, LocalAccountFinancialView>,
    counterparty: &str,
) -> Option<&'a ResidentAccountDisputeView> {
    account_views
        .get(counterparty)
        .and_then(|view| view.dispute.as_ref())
}

fn last4(entity_id: &str) -> &str {
    &entity_id[entity_id.len().saturating_sub(4)..]
}

/// Whether the draft or the sent batch holds such a row.
fn any_batch(state: &EntityStateSlice, matches: impl Fn(&JBatch) -> bool) -> bool {
    state.j_batch_state.as_ref().is_some_and(|j_state| {
        matches(&j_state.batch)
            || j_state
                .sent_batch
                .as_ref()
                .is_some_and(|sent| matches(&sent.batch))
    })
}

/// Both dispute commands create the batch state and say that an older batch is
/// still in flight, before they look at the Account.
fn note_sent_batch(
    state: &mut EntityStateSlice,
    operation: &str,
    events: &mut Vec<EntityFrameEvent>,
) {
    let j_state = state.j_batch_state.get_or_insert_with(JBatchState::default);
    if let Some(sent) = j_state.sent_batch.as_ref() {
        status(
            events,
            format!(
                "ℹ️ {operation} queued to current batch while sentBatch nonce={} is still pending",
                sent.entity_nonce
            ),
        );
    }
}

/// Once no chain can pay an order its book owner forgets it, so that answer may never come.
fn removal_is_awaited(
    state: &EntityStateSlice,
    order_id: &CanonicalValue,
) -> Result<bool, EntityKernelError> {
    let CanonicalValue::String(order_id) = order_id else {
        return Err(invalid("prepareDispute", "PENDING_REMOVALS"));
    };
    let route = state
        .cross_jurisdiction_swaps
        .as_ref()
        .and_then(|routes| routes.get(order_id));
    match route {
        Some(route) => Ok(state.timestamp < crate::cross_j::route_end(route)?),
        None => Ok(true),
    }
}

/// Why this Account's dispute evidence may still change.
fn readiness_issues(
    state: &EntityStateSlice,
    preparation: Option<&CanonicalValue>,
) -> Result<Vec<String>, EntityKernelError> {
    let Some(preparation) = preparation else {
        return Ok(Vec::new());
    };
    let fields = object(preparation, "prepareDispute", "DISPUTE_PREPARE")?;
    let ready_after = fields.u64_field("readyAfter").unwrap_or(0);
    let pending = match fields.field("pendingOrderbookRemovalIds") {
        Some(CanonicalValue::Array(rows)) => rows
            .iter()
            .map(|row| removal_is_awaited(state, row))
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|awaited| *awaited)
            .count(),
        None => 0,
        Some(_) => return Err(invalid("prepareDispute", "PENDING_REMOVALS")),
    };
    let mut issues = Vec::new();
    if ready_after > state.timestamp {
        issues.push(format!("cooldown:{}ms", ready_after - state.timestamp));
    }
    if pending > 0 {
        issues.push(format!("orderbookRemovals:{pending}"));
    }
    Ok(issues)
}

/// Wake this dispute again. An Entity without a scheduler has no wakes.
fn schedule_deadline(
    state: &mut EntityStateSlice,
    counterparty: &str,
    trigger_at: u64,
) -> Result<(), EntityKernelError> {
    let Some(crontab) = state.crontab.as_mut() else {
        return Ok(());
    };
    crate::schedule_hook(
        crontab,
        crate::ScheduledHook {
            id: format!("dispute-deadline:{}", counterparty.to_lowercase()),
            trigger_at: trigger_at.min(MAX_SAFE_INTEGER),
            kind: crate::ScheduledHookKind::DisputeDeadline {
                account_id: counterparty.to_string(),
            },
        },
    )
}

fn push_broadcast(
    state: &EntityStateSlice,
    outputs: &mut Vec<LocalEntityOutput>,
) -> Result<(), EntityKernelError> {
    outputs.push(LocalEntityOutput {
        entity_id: state.entity_id.clone(),
        target_signer_id: None,
        entity_txs: vec![crate::LocalEntityOutputTx::Projected(
            crate::CanonicalEntityTx::from_frame_projection(
                crate::EntityTxKind::JBroadcast,
                CanonicalValue::Object(Vec::new()),
            )
            .map_err(|error| invalid("j_broadcast", error.to_string()))?,
        )],
    });
    Ok(())
}

/// A latch only resumes after a sent receipt. An idle dirty draft needs a
/// signed self-output now, or its retry hook waits forever on the same draft.
fn request_draft_broadcast(
    state: &mut EntityStateSlice,
    outputs: &mut Vec<LocalEntityOutput>,
) -> Result<(), EntityKernelError> {
    let j_state = state.j_batch_state.get_or_insert_with(JBatchState::default);
    j_state.auto_broadcast_draft = true;
    if j_state.sent_batch.is_some() {
        return Ok(());
    }
    push_broadcast(state, outputs)
}

pub(crate) fn clause_evaluator(
    dispute: &ResidentAccountDisputeView,
    kind: &'static str,
) -> Result<[u8; 20], EntityKernelError> {
    dispute
        .clause_evaluator
        .ok_or_else(|| invalid(kind, "CLAUSE_EVALUATOR_MISSING"))
}

/// The ProofBody of our committed Account state and its hash.
fn committed_body(
    dispute: &ResidentAccountDisputeView,
    kind: &'static str,
) -> Result<(ProofBody, [u8; 32]), EntityKernelError> {
    hashed_body(&dispute.proof_body, kind)
}

fn hashed_body(
    body: &Result<xln_rscore_engine::DisputeProofBody, String>,
    kind: &'static str,
) -> Result<(ProofBody, [u8; 32]), EntityKernelError> {
    let body = body.clone().map_err(|error| invalid(kind, error))?;
    let body = proof_body_from_engine(body).map_err(|error| invalid(kind, error.to_string()))?;
    let hash = proof_body_hash(&body).map_err(|error| invalid(kind, error.to_string()))?;
    Ok((body, hash))
}

/// The digest that a dispute Hanko of this Account signs.
pub(crate) fn proof_digest(
    state: &EntityStateSlice,
    dispute: &ResidentAccountDisputeView,
    counterparty: &str,
    (nonce, proposer_is_left): (u64, bool),
    body_hash: &[u8; 32],
    watch_seed: &[u8; 32],
) -> Result<[u8; 32], EntityKernelError> {
    let owner = entity_word(&state.entity_id, "dispute")?;
    let peer = entity_word(counterparty, "dispute")?;
    let (left, right) = if dispute.owner_is_left {
        (owner, peer)
    } else {
        (peer, owner)
    };
    Ok(xln_rscore_engine::dispute_proof_hash(
        dispute.domain.chain_id(),
        dispute.domain.depository_address().as_bytes(),
        &left,
        &right,
        nonce,
        proposer_is_left,
        body_hash,
        watch_seed,
    ))
}

/// What this Account publishes as its `activeDispute` before the chain answers.
fn active_dispute_value(
    dispute: &ResidentAccountDisputeView,
    proof: &InitialDisputeProof,
    nonce: u64,
) -> Result<CanonicalValue, EntityKernelError> {
    const KIND: &str = "disputeStart";
    let text = |bytes: &[u8]| CanonicalValue::String(hex(bytes));
    Ok(CanonicalValue::Object(vec![
        (
            "startedByLeft".into(),
            CanonicalValue::Bool(dispute.owner_is_left),
        ),
        ("initialProofbodyHash".into(), text(&proof.proofbody_hash)),
        ("initialNonce".into(), number(nonce, KIND)?),
        (
            "initialProposerIsLeft".into(),
            CanonicalValue::Bool(proof.proposer_is_left),
        ),
        // Depository chooses the authoritative timeout at inclusion height.
        ("disputeTimeout".into(), number(0, KIND)?),
        ("jNonce".into(), number(dispute.j_nonce, KIND)?),
        (
            "starterInitialArguments".into(),
            text(&proof.starter_initial_arguments),
        ),
        (
            "starterCounterArguments".into(),
            text(&proof.starter_counter_arguments),
        ),
        (
            "starterCounterProofCommitment".into(),
            text(&proof.starter_counter_proof_commitment),
        ),
        ("observedOnChain".into(), CanonicalValue::Bool(false)),
        ("finalizeQueued".into(), CanonicalValue::Bool(false)),
    ]))
}

/// The start that a finished preparation asked for (TS `startIntent`).
fn intended_start(
    counterparty: &str,
    preparation: Option<&CanonicalValue>,
) -> Result<DisputeStartEntityTx, EntityKernelError> {
    let intent = preparation
        .map(|value| object(value, "prepareDispute", "DISPUTE_PREPARE"))
        .transpose()?
        .and_then(|fields| fields.field("startIntent"))
        .map(|value| object(value, "prepareDispute", "START_INTENT"))
        .transpose()?;
    let text = |name| intent?.text_field(name).map(str::to_string);
    Ok(DisputeStartEntityTx {
        counterparty_entity_id: counterparty.to_string(),
        description: text("description"),
        cross_jurisdiction_route_id: text("crossJurisdictionRouteId"),
        starter_initial_arguments: text("starterInitialArguments"),
    })
}

/// Queue the prepared start once its evidence is stable
/// (TS `draftPreparedDisputeStartIfReady`).
pub(crate) fn draft_prepared_dispute_start(
    state: &mut EntityStateSlice,
    counterparty: &str,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    runtime_seed: Option<&str>,
    mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
    routed_outputs: &mut Vec<LocalEntityOutput>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    let Some(dispute) = view(account_views, counterparty) else {
        return Ok(());
    };
    let preparation = dispute.dispute_prepare.as_ref();
    if dispute.status != "dispute_preparing"
        || preparation.is_none()
        || !readiness_issues(state, preparation)?.is_empty()
    {
        return Ok(());
    }
    let tx = intended_start(counterparty, preparation)?;
    start(
        state,
        tx,
        Some(dispute),
        runtime_seed,
        mutations,
        routed_outputs,
        events,
    )
}

/// The Account this start may use, or the reason why there is none.
fn admit_start<'a>(
    state: &EntityStateSlice,
    counterparty: &str,
    dispute: Option<&'a ResidentAccountDisputeView>,
) -> Result<Result<&'a ResidentAccountDisputeView, String>, EntityKernelError> {
    let last4 = last4(counterparty);
    let Some(dispute) = dispute else {
        return Ok(Err(format!(
            "❌ No account with {last4} - cannot start dispute"
        )));
    };
    if dispute.status == "disputed" {
        return Ok(Err(format!(
            "❌ Account with {last4} is disputed - reopen required"
        )));
    }
    if dispute.status != "dispute_preparing" {
        return Ok(Err(format!(
            "❌ Account with {last4} must enter dispute preparation before disputeStart"
        )));
    }
    let issues = readiness_issues(state, dispute.dispute_prepare.as_ref())?;
    if !issues.is_empty() {
        return Ok(Err(format!(
            "⏳ disputeStart blocked until evidence is stable for {last4}: {}",
            issues.join("; ")
        )));
    }
    let peer = entity_word(counterparty, "disputeStart")?;
    if any_batch(state, |batch| {
        batch
            .dispute_starts
            .iter()
            .any(|row| row.counterentity == peer)
    }) {
        return Ok(Err(format!(
            "ℹ️ disputeStart already queued for {last4} (awaiting batch lifecycle)"
        )));
    }
    Ok(Ok(dispute))
}

/// Whether the peer's stored proof still opens a dispute on chain: its digest
/// is the one we verified, and its board is valid now or within its grace.
fn start_hanko_is_valid(
    state: &EntityStateSlice,
    counterparty: &str,
    dispute: &ResidentAccountDisputeView,
    stored_digest: &[u8; 32],
    proof: &InitialDisputeProof,
    nonce: u64,
) -> Result<bool, EntityKernelError> {
    let digest = proof_digest(
        state,
        dispute,
        counterparty,
        (nonce, proof.proposer_is_left),
        &proof.proofbody_hash,
        &proof.watch_seed,
    )?;
    if *stored_digest != digest {
        return Err(invalid(
            "disputeStart",
            format!(
                "DISPUTE_STORED_HASH_MISMATCH:{counterparty}:{}:{}",
                hex(stored_digest),
                hex(&digest)
            ),
        ));
    }
    Ok(xln_rscore_engine::verify_hanko_with_boards(
        &proof.sig,
        &digest,
        &proof.counterentity,
        &|entity| state.board_authority(entity),
        state.timestamp,
        true,
    )
    .is_ok())
}

/// Our arguments for the strongest proof we signed above the peer's, and the commitment that names
/// that proof: our refusal of its frame, or our unanswered proposal. The peer may answer our start
/// with it, and without the commitment the chain takes no arguments of ours. The chain takes one
/// commitment, so of two such proofs only the stronger is covered. TS `buildCounterEvidence`.
fn counter_evidence(
    state: &EntityStateSlice,
    dispute: &ResidentAccountDisputeView,
    counterparty: &str,
    initial_rank: (u64, bool),
    initial_hash: &[u8; 32],
    initial_arguments: &[u8],
) -> Result<(Vec<u8>, [u8; 32]), EntityKernelError> {
    const KIND: &str = "disputeStart";
    const NONE: (Vec<u8>, [u8; 32]) = (Vec::new(), ZERO_WORD);
    let proposal = dispute.pending_dispute.as_ref().map(|draft| (draft, true));
    let refusal = dispute.local_dispute.as_ref().map(|draft| (draft, false));
    // `max_by_key` keeps the last of two equal proofs, and TS keeps the proposal.
    let Some((draft, proposed)) = [refusal, proposal]
        .into_iter()
        .flatten()
        .filter(|(draft, _)| (draft.nonce, draft.proposer_is_left) > initial_rank)
        .max_by_key(|(draft, _)| (draft.nonce, draft.proposer_is_left))
    else {
        return Ok(NONE);
    };
    let arguments = if proposed {
        let Some(next) = dispute.post_pending.as_ref() else {
            return Ok(NONE);
        };
        // Chain finality may have moved this Account after we signed. The start still goes out.
        if hashed_body(&next.proof_body, KIND)?.1 != draft.proof_body_hash {
            return Ok(NONE);
        }
        arguments_after_own_proposal(state, dispute.owner_is_left, next, counterparty)?
    } else if draft.proof_body_hash == *initial_hash {
        // A refusal signs the committed state again, so the initial arguments fit it.
        initial_arguments.to_vec()
    } else {
        return Ok(NONE);
    };
    // Optional evidence must never stop a dispute: what does not fit beside the initial arguments
    // is left out (TS `sanitizeOptionalDisputeStarterArgumentPair`).
    if arguments.is_empty() || initial_arguments.len() + arguments.len() > MAX_ARGUMENT_BYTES {
        return Ok(NONE);
    }
    let commitment = Keccak256::digest(ethabi::encode(&[
        ethabi::Token::Uint(draft.nonce.into()),
        ethabi::Token::Bool(draft.proposer_is_left),
        ethabi::Token::FixedBytes(draft.proof_body_hash.to_vec()),
    ]));
    Ok((arguments, commitment.into()))
}

/// TS `handleDisputeStart`. The preparation paths call it with the view that
/// their own change of the Account gives.
pub(super) fn start(
    state: &mut EntityStateSlice,
    tx: DisputeStartEntityTx,
    dispute: Option<&ResidentAccountDisputeView>,
    runtime_seed: Option<&str>,
    mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
    routed_outputs: &mut Vec<LocalEntityOutput>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "disputeStart";
    let counterparty = tx.counterparty_entity_id.as_str();
    if let Some(route_id) = tx.cross_jurisdiction_route_id.as_deref() {
        crate::cross_j::validate_cross_jurisdiction_dispute_route(
            state,
            counterparty,
            dispute,
            route_id,
        )?;
    }
    note_sent_batch(state, KIND, events);
    let dispute = match admit_start(state, counterparty, dispute)? {
        Ok(dispute) => dispute,
        Err(reason) => {
            status(events, reason);
            return Ok(());
        }
    };
    let adopted = dispute.post_settlement_dispute.as_ref();
    if adopted.is_some() {
        let adopt = AccountEnvelopeMutation::AdoptPostSettlementDispute;
        mutations.push((counterparty.to_string(), adopt));
    }
    let stored = adopted.or(dispute.counterparty_dispute.as_ref());
    let Some((stored, hanko)) = stored.and_then(|stored| {
        let hanko = stored.hanko.clone().filter(|hanko| !hanko.is_empty())?;
        Some((stored, hanko))
    }) else {
        status(
            events,
            "❌ Missing counterparty dispute hanko - cannot start dispute",
        );
        return Ok(());
    };
    let (body, body_hash) = committed_body(dispute, KIND)?;
    if body_hash != stored.proof_body_hash {
        return Err(invalid(
            KIND,
            format!(
                "DISPUTE_START_PROOFBODY_HASH_MISMATCH:{counterparty}:{}:{}",
                hex(&stored.proof_body_hash),
                hex(&body_hash)
            ),
        ));
    }
    // Pull semantics come from the signed ProofBody, never from a route hint.
    let has_pulls =
        crate::cross_j::proof_body_has_signed_pulls(&body, clause_evaluator(dispute, KIND)?)?;
    if let Some(route_id) = tx.cross_jurisdiction_route_id.as_deref()
        && !has_pulls
    {
        return Err(invalid(
            KIND,
            format!("DISPUTE_START_CROSS_J_PROOF_PULLS_MISSING:{route_id}"),
        ));
    }
    if stored.nonce == 0 {
        return Err(invalid(KIND, "DISPUTE_START_HANKO_NONCE_INVALID:0"));
    }
    if stored.nonce <= dispute.j_nonce {
        status(
            events,
            format!(
                "❌ Stale dispute proof nonce {} (on-chain={}) - reopen required",
                stored.nonce, dispute.j_nonce
            ),
        );
        return Ok(());
    }
    let starter_initial_arguments = match tx
        .starter_initial_arguments
        .as_deref()
        .filter(|value| *value != "0x")
    {
        Some(value) => sanitized(bytes(value, KIND, "STARTER_ARGUMENTS").unwrap_or_default()),
        None => own_arguments(state, dispute, counterparty)?,
    };
    let (starter_counter_arguments, starter_counter_proof_commitment) = counter_evidence(
        state,
        dispute,
        counterparty,
        (stored.nonce, stored.proposer_is_left),
        &body_hash,
        &starter_initial_arguments,
    )?;
    let proof = InitialDisputeProof {
        counterentity: entity_word(counterparty, KIND)?,
        nonce: U256::from(stored.nonce),
        proposer_is_left: stored.proposer_is_left,
        proofbody_hash: body_hash,
        watch_seed: body.watch_seed,
        initial_proofbody: body,
        sig: hanko,
        starter_initial_arguments,
        starter_counter_arguments,
        starter_counter_proof_commitment,
    };
    if !start_hanko_is_valid(
        state,
        counterparty,
        dispute,
        &stored.hash,
        &proof,
        stored.nonce,
    )? {
        status(
            events,
            format!(
                "❌ Counterparty dispute proof invalid for current account snapshot; \
                 nonce={} onChain={} source=counterpartyHanko",
                stored.nonce, dispute.j_nonce
            ),
        );
        return Ok(());
    }
    let active_dispute = match dispute.active_dispute.clone() {
        Some(active) => active,
        None => active_dispute_value(dispute, &proof, stored.nonce)?,
    };
    let body = has_pulls.then(|| proof.initial_proofbody.clone());
    let j_state = state.j_batch_state.get_or_insert_with(JBatchState::default);
    j_state.batch.dispute_starts.push(proof);
    mutations.push((
        counterparty.to_string(),
        AccountEnvelopeMutation::ReplaceDisputeLifecycle {
            status: "disputed".into(),
            dispute_prepare: None,
            active_dispute: Some(active_dispute),
        },
    ));
    if let Some(body) = body {
        queue_start_registrations(
            state,
            counterparty,
            &body,
            clause_evaluator(dispute, KIND)?,
            runtime_seed,
            events,
        )?;
        request_draft_broadcast(state, routed_outputs)?;
    }
    status(
        events,
        format!(
            "⚔️ Dispute started vs {} {} - account frozen, use jBroadcast to commit",
            last4(counterparty),
            parenthesized(tx.description.as_deref()),
        ),
    );
    Ok(())
}

fn parenthesized(description: Option<&str>) -> String {
    description
        .filter(|value| !value.is_empty())
        .map(|value| format!("({value})"))
        .unwrap_or_default()
}

/// A verified Target witness may have arrived while the preparation ran. Its registration counts from the
/// moment it is mined, also before the start, so it leaves in the deadline batch ahead of it.
fn queue_start_registrations(
    state: &mut EntityStateSlice,
    counterparty: &str,
    body: &ProofBody,
    clause_evaluator: [u8; 20],
    runtime_seed: Option<&str>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "disputeStart";
    crate::cross_j::flush_deferred_hash_ladder_reveals(state, Some(counterparty))?;
    let claims = crate::cross_j::queue_source_hub_claim_registrations(
        state,
        counterparty,
        runtime_seed.unwrap_or_default(),
        body,
        clause_evaluator,
    )?;
    let batch_in_flight = state
        .j_batch_state
        .as_ref()
        .is_some_and(|j_state| j_state.sent_batch.is_some());
    for claim in claims {
        let route_id = claim.route_id;
        match claim.result {
            RevealQueueResult::AlreadyQueued => {}
            RevealQueueResult::Queued => status(
                events,
                format!(
                    "🌉 Cross-j claim {route_id}: source reveal leaves before the dispute start"
                ),
            ),
            RevealQueueResult::Deferred if batch_in_flight => status(
                events,
                format!("⏳ Cross-j claim {route_id}: start/reveal held behind immutable jBatch"),
            ),
            RevealQueueResult::Deferred => {
                return Err(invalid(
                    KIND,
                    format!("DISPUTE_START_SOURCE_CLAIM_NOT_ATOMIC:{route_id}"),
                ));
            }
            RevealQueueResult::WindowExpired => status(
                events,
                format!("❌ Cross-j claim {route_id}: source reveal missed its deadline"),
            ),
        }
    }
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "dispute authority, evidence views, and ordered effect sinks stay explicit at the security boundary"
)]
pub(super) fn apply_prepare(
    state: &mut EntityStateSlice,
    tx: PrepareDisputeEntityTx,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    runtime_seed: Option<&str>,
    mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
    routed_outputs: &mut Vec<LocalEntityOutput>,
    events: &mut Vec<EntityFrameEvent>,
    orderbook_deltas: &mut Vec<SameJOutputDelta>,
) -> Result<(), EntityKernelError> {
    const KIND: &str = "prepareDispute";
    let counterparty = tx.counterparty_entity_id.as_str();
    let last4 = last4(counterparty);
    let Some(dispute) = view(account_views, counterparty) else {
        status(
            events,
            format!("❌ No account with {last4} - cannot prepare dispute"),
        );
        return Ok(());
    };
    if dispute.active_dispute.is_some() || dispute.status == "disputed" {
        status(
            events,
            format!("ℹ️ Dispute already active/queued for {last4}"),
        );
        return Ok(());
    }
    // The intended start keeps this route, so a wrong one would freeze the Account for nothing.
    if let Some(route_id) = tx.cross_jurisdiction_route_id.as_deref() {
        crate::cross_j::validate_cross_jurisdiction_dispute_route(
            state,
            counterparty,
            Some(dispute),
            route_id,
        )?;
    }
    if dispute.status == "dispute_preparing" {
        let issues = readiness_issues(state, dispute.dispute_prepare.as_ref())?;
        if !issues.is_empty() {
            status(
                events,
                format!(
                    "⏳ Dispute preparation still pending for {last4}: {}",
                    issues.join("; ")
                ),
            );
            return Ok(());
        }
        let intended = intended_start(counterparty, dispute.dispute_prepare.as_ref())?;
        return start(
            state,
            intended,
            Some(dispute),
            runtime_seed,
            mutations,
            routed_outputs,
            events,
        );
    }
    // The request is judged before anything moves. TS `handlePrepareDispute`.
    let ready_after = state
        .timestamp
        .checked_add(tx.min_cooldown_ms)
        .filter(|ready_after| *ready_after <= xln_rscore_protocol::JS_MAX_SAFE_INTEGER)
        .ok_or_else(|| EntityKernelError::rejected(KIND, "PREPARE_DISPUTE_COOLDOWN_INVALID"))?;
    let pending_removals = remove_resting_orders(
        state,
        counterparty,
        dispute,
        routed_outputs,
        events,
        orderbook_deltas,
    )?;
    let description = tx
        .description
        .unwrap_or_else(|| "prepare-dispute".to_string());
    let reason = if description.is_empty() {
        "prepare-dispute".to_string()
    } else {
        description.clone()
    };
    let mut intent = vec![("description".into(), CanonicalValue::String(description))];
    for (name, value) in [
        ("starterInitialArguments", tx.starter_initial_arguments),
        ("crossJurisdictionRouteId", tx.cross_jurisdiction_route_id),
    ] {
        if let Some(value) = value {
            intent.push((name.into(), CanonicalValue::String(value)));
        }
    }
    let mut preparation = vec![
        ("startedAt".into(), number(state.timestamp, KIND)?),
        ("readyAfter".into(), number(ready_after, KIND)?),
        ("reason".into(), CanonicalValue::String(reason)),
        ("startIntent".into(), CanonicalValue::Object(intent)),
    ];
    if !pending_removals.is_empty() {
        preparation.push((
            "pendingOrderbookRemovalIds".into(),
            CanonicalValue::Array(
                pending_removals
                    .into_iter()
                    .map(CanonicalValue::String)
                    .collect(),
            ),
        ));
    }
    // TS commits the prepared envelope before attempting the ready start.
    // A missing counterparty Hanko leaves this exact preparation in place;
    // dropping it here would make the next deterministic retry forget intent.
    let mut prepared = dispute.clone();
    prepared.status = "dispute_preparing".into();
    prepared.dispute_prepare = Some(CanonicalValue::Object(preparation));
    mutations.push((
        counterparty.to_string(),
        AccountEnvelopeMutation::ReplaceDisputeLifecycle {
            status: prepared.status.clone(),
            dispute_prepare: prepared.dispute_prepare.clone(),
            active_dispute: None,
        },
    ));
    let issues = readiness_issues(state, prepared.dispute_prepare.as_ref())?;
    if !issues.is_empty() {
        status(
            events,
            format!(
                "⏳ Dispute prepared vs {last4}; waiting for stable evidence: {}",
                issues.join("; ")
            ),
        );
        return Ok(());
    }
    status(
        events,
        format!(
            "⏳ Dispute prepared vs {last4}; evidence currently stable, queue disputeStart when ready"
        ),
    );
    let intended = intended_start(counterparty, prepared.dispute_prepare.as_ref())?;
    start(
        state,
        intended,
        Some(&prepared),
        runtime_seed,
        mutations,
        routed_outputs,
        events,
    )
}

/// Once preparation freezes Account consensus, its resting orders must stop
/// matching before calldata is committed. Returns the sorted orders whose
/// removal another Entity still has to confirm.
pub(crate) fn remove_resting_orders(
    state: &mut EntityStateSlice,
    counterparty: &str,
    dispute: &ResidentAccountDisputeView,
    routed_outputs: &mut Vec<LocalEntityOutput>,
    events: &mut Vec<EntityFrameEvent>,
    orderbook_deltas: &mut Vec<SameJOutputDelta>,
) -> Result<Vec<String>, EntityKernelError> {
    let mut local_removed = 0_usize;
    let mut remote = Vec::new();
    let same_chain = dispute
        .swap_offers
        .iter()
        .map(|offer| (counterparty.to_string(), offer.offer_id.clone()));
    let mut local = same_chain.collect::<Vec<_>>();
    for (order_id, route_hash) in &dispute.source_orders {
        let route = crate::cross_j::recorded_route(state, order_id, route_hash)?;
        match plan_dispute_book_removal(&state.entity_id, counterparty, route)? {
            None => {}
            Some(DisputeBookRemovalPlan::Local { source_entity_id }) => {
                // The order never trades again, so nothing keeps its admission open.
                crate::cross_j::close_admission(
                    state,
                    format!("{source_entity_id}:{order_id}"),
                    state.timestamp,
                    EntityTxKind::RemoveCrossJurisdictionBookOrder,
                )?;
                local.push((source_entity_id, order_id.clone()));
            }
            Some(DisputeBookRemovalPlan::Remote { output }) => {
                remote.push(order_id.clone());
                routed_outputs.push(output);
            }
        }
    }
    for (account_id, offer_id) in local {
        let order_id = format!("{account_id}:{offer_id}");
        if state
            .orderbook
            .as_ref()
            .is_some_and(|orderbook| orderbook.pair_by_order.contains_key(&order_id))
        {
            local_removed += 1;
        }
        orderbook_deltas.push(SameJOutputDelta::DisputeRemove {
            account_id,
            offer_id,
        });
    }
    if local_removed > 0 || !remote.is_empty() {
        status(
            events,
            format!(
                "⚔️ Dispute removed {local_removed} local orderbook row(s), queued {} remote row removal(s)",
                remote.len(),
            ),
        );
    }
    Ok(remote)
}

pub(super) fn apply_start(
    state: &mut EntityStateSlice,
    tx: DisputeStartEntityTx,
    account_views: &BTreeMap<String, LocalAccountFinancialView>,
    runtime_seed: Option<&str>,
    mutations: &mut Vec<(String, AccountEnvelopeMutation)>,
    routed_outputs: &mut Vec<LocalEntityOutput>,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    let dispute = view(account_views, &tx.counterparty_entity_id);
    start(
        state,
        tx,
        dispute,
        runtime_seed,
        mutations,
        routed_outputs,
        events,
    )
}

fn set_object_field(value: &mut CanonicalValue, name: &str, next: Option<CanonicalValue>) {
    let CanonicalValue::Object(fields) = value else {
        return;
    };
    fields.retain(|(field, _)| field != name);
    if let Some(next) = next {
        fields.push((name.to_string(), next));
    }
}

#[cfg(test)]
#[path = "dispute/tests.rs"]
mod tests;
