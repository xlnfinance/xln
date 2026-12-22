use super::governance_lifecycle::{
    DurableGovernanceAttempt, MAX_SAFE_INTEGER, PublicationPayload, attempt_id, payload_hash,
};
use super::lifecycle::{JSubmitLifecycleError, error};
use serde_json::{Value, json};
use xln_rscore_entity_kernel::j_batch::{HashLadderRegistration, HashLadderWitness};
use xln_rscore_protocol::CanonicalValue;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

pub(super) fn registration_value(value: &HashLadderRegistration) -> Value {
    json!({"fullHash":hex(&value.full_hash), "partialRoot":hex(&value.partial_root),
        "deadline":value.deadline, "witness":{
            "fillRatio":value.witness.fill_ratio, "fullSecret":hex(&value.witness.full_secret),
            "reveals":value.witness.reveals.iter().map(|v| hex(v)).collect::<Vec<_>>()}})
}

pub(super) fn parse_registration(
    value: &Value,
) -> Result<HashLadderRegistration, JSubmitLifecycleError> {
    fn word(value: Option<&Value>) -> Result<[u8; 32], JSubmitLifecycleError> {
        hex::decode(
            value
                .and_then(Value::as_str)
                .and_then(|v| v.strip_prefix("0x"))
                .ok_or_else(|| error("REVEAL_WORD"))?,
        )
        .map_err(|_| error("REVEAL_WORD"))?
        .try_into()
        .map_err(|_| error("REVEAL_WORD"))
    }
    let witness = value
        .get("witness")
        .ok_or_else(|| error("REVEAL_WITNESS"))?;
    let reveals = witness
        .get("reveals")
        .and_then(Value::as_array)
        .filter(|v| v.len() == 4)
        .ok_or_else(|| error("REVEAL_NODES"))?;
    Ok(HashLadderRegistration {
        full_hash: word(value.get("fullHash"))?,
        partial_root: word(value.get("partialRoot"))?,
        deadline: value
            .get("deadline")
            .and_then(Value::as_u64)
            .filter(|v| (1..=MAX_SAFE_INTEGER).contains(v))
            .ok_or_else(|| error("REVEAL_DEADLINE"))?,
        witness: HashLadderWitness {
            fill_ratio: witness
                .get("fillRatio")
                .and_then(Value::as_u64)
                .filter(|v| *v > 0 && *v <= 65535)
                .ok_or_else(|| error("REVEAL_RATIO"))? as u16,
            full_secret: word(witness.get("fullSecret"))?,
            reveals: [
                word(reveals.first())?,
                word(reveals.get(1))?,
                word(reveals.get(2))?,
                word(reveals.get(3))?,
            ],
        },
    })
}

pub(super) fn prepare_target_reveal(
    jurisdiction_name: String,
    entity_id: [u8; 32],
    registration: HashLadderRegistration,
    signer_id: String,
    timestamp: u64,
) -> Result<DurableGovernanceAttempt, JSubmitLifecycleError> {
    let signer_id = hex::decode(
        signer_id
            .strip_prefix("0x")
            .ok_or_else(|| error("REVEAL_SIGNER"))?,
    )
    .map_err(|_| error("REVEAL_SIGNER"))?
    .try_into()
    .map_err(|_| error("REVEAL_SIGNER"))?;
    let mut value = DurableGovernanceAttempt {
        jurisdiction_name,
        shareholder_entity_id: entity_id,
        proposal_hash: registration.slot().0,
        payload: PublicationPayload::TargetReveal { registration },
        signer_id,
        timestamp,
        payload_hash: [0; 32],
        attempt_id: String::new(),
        attempt_number: 1,
        attempted_at: timestamp,
        eligible_at: timestamp,
    };
    value.payload_hash = payload_hash(&value)?;
    value.attempt_id = attempt_id(&value, 1)?;
    Ok(value)
}

/// Nothing is left to publish once the slot is closed, the route is over or the finalized slot
/// already pays this ratio. An RPC receipt proves none of this: its block can still be orphaned, so
/// the publication is sent until then.
pub(crate) fn is_target_reveal_retired(
    replica: &crate::RuntimeReplica,
    attempt: &DurableGovernanceAttempt,
    now: u64,
) -> Result<bool, JSubmitLifecycleError> {
    let PublicationPayload::TargetReveal { registration } = &attempt.payload else {
        return Ok(false);
    };
    if now / 1_000 > registration.deadline {
        return Ok(true);
    }
    let Some((state, live)) =
        replica.entity_slot(&attempt.shareholder_entity_id, &hex(&attempt.signer_id))
    else {
        return Ok(false);
    };
    let authority = &live.entity_consensus.state.authority;
    let jurisdiction = authority.config.jurisdiction.as_ref();
    let own_name = CanonicalValue::String(attempt.jurisdiction_name.clone());
    if jurisdiction.and_then(|value| value.field("name")) != Some(&own_name) {
        return Ok(false);
    }
    xln_rscore_entity_kernel::is_target_reveal_settled(
        &state.entity,
        Some(authority),
        registration,
        attempt.timestamp > now,
    )
    .map_err(|reason| error(reason.to_string()))
}

/// Native poll and startup share this rule; no new salvage input is needed. A retired publication
/// is due at once, so that it leaves the outbox without a transaction.
pub(crate) fn target_reveal_is_due(
    replica: &crate::RuntimeReplica,
    attempt: &DurableGovernanceAttempt,
    now: u64,
    queued: &std::collections::VecDeque<crate::RuntimeTx>,
) -> Result<bool, JSubmitLifecycleError> {
    let has_result = queued.iter().any(|tx| {
        matches!(tx, crate::RuntimeTx::RecordGovernanceJSubmitResult(result)
            if result.attempt_id == attempt.attempt_id)
    });
    Ok(!has_result
        && (attempt.eligible_at <= now
            || is_target_reveal_retired(replica, attempt, replica.state.timestamp)?))
}

pub(crate) fn due_target_reveals(
    replica: &crate::RuntimeReplica,
    now: u64,
    queued: &std::collections::VecDeque<crate::RuntimeTx>,
) -> Result<Vec<DurableGovernanceAttempt>, JSubmitLifecycleError> {
    let mut due = Vec::new();
    for attempt in super::decode_pending_governance_attempts(replica.durable.infrastructure())? {
        if matches!(attempt.payload, PublicationPayload::TargetReveal { .. })
            && target_reveal_is_due(replica, &attempt, now, queued)?
        {
            due.push(attempt);
        }
    }
    Ok(due)
}

#[cfg(test)]
#[path = "target_reveal_tests.rs"]
mod finality_tests;
