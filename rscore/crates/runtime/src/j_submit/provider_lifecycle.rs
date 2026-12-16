use ethabi::ethereum_types::U256;
use serde_json::{Map, Value, json};
use sha3::{Digest, Keccak256};
use xln_rscore_entity_kernel::{
    EntityRegistryActionIntent, EntityRegistryActionPayload,
    canonical_entity_registry_action_intent, decode_canonical_entity_registry_action_intent,
};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use crate::{RuntimeReplica, tagged_json_from_canonical_value};

use super::lifecycle::{
    JAdapterFailure, JSubmitLifecycleError, error, fixed_hex, hanko_for_kind,
    infrastructure_pending_mut, metadata_object, normalize, pending_tx_type, safe_number,
    stable_json,
};

const RETRY_MS: u64 = 60_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetryEntityRegistryActionData {
    pub entity_id: String,
    pub signer_id: String,
    pub jurisdiction_name: String,
    pub action_hash: String,
    pub action_nonce: U256,
    pub generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DurableEntityRegistryActionAttempt {
    pub jurisdiction_name: String,
    pub intent: EntityRegistryActionIntent,
    pub signer_id: [u8; 20],
    pub hanko: Vec<u8>,
    pub attempt_id: String,
    pub attempt_number: u64,
    pub attempted_at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntityRegistryActionResultOutcome {
    Submitted,
    EventBarrier,
    TransientFailure,
    TerminalFailure,
    Reconciled,
}

impl EntityRegistryActionResultOutcome {
    fn text(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::EventBarrier => "eventBarrier",
            Self::TransientFailure => "transientFailure",
            Self::TerminalFailure => "terminalFailure",
            Self::Reconciled => "reconciled",
        }
    }

    fn parse(value: &str) -> Result<Self, JSubmitLifecycleError> {
        match value {
            "submitted" => Ok(Self::Submitted),
            "eventBarrier" => Ok(Self::EventBarrier),
            "transientFailure" => Ok(Self::TransientFailure),
            "terminalFailure" => Ok(Self::TerminalFailure),
            "reconciled" => Ok(Self::Reconciled),
            _ => Err(error("PROVIDER_RESULT_OUTCOME")),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityRegistryActionResultData {
    pub entity_id: String,
    pub signer_id: String,
    pub jurisdiction_name: String,
    pub action_hash: String,
    pub action_nonce: U256,
    pub generation: u64,
    pub attempt_id: String,
    pub attempt_number: u64,
    pub attempted_at: u64,
    pub outcome: EntityRegistryActionResultOutcome,
    pub message: Option<String>,
    pub adapter_failure: Option<JAdapterFailure>,
    pub transaction_hash: Option<String>,
}

fn u256_value(value: U256) -> Value {
    json!({"__xlnType":"BigInt", "value":value.to_string()})
}

fn action_type(payload: &EntityRegistryActionPayload) -> &'static str {
    match payload {
        EntityRegistryActionPayload::Transfer { .. } => "entityRegistryTransfer",
        EntityRegistryActionPayload::ReleaseControlShares { .. } => {
            "entityRegistryReleaseControlShares"
        }
        EntityRegistryActionPayload::Cancel { .. } => "entityRegistryCancelAction",
    }
}

pub fn build_entity_registry_action_attempt_id(
    retry: &RetryEntityRegistryActionData,
    attempt_number: u64,
) -> Result<String, JSubmitLifecycleError> {
    if retry.generation == 0 || attempt_number == 0 || retry.action_nonce.is_zero() {
        return Err(error("ENTITY_REGISTRY_ACTION_ATTEMPT_IDENTITY_INVALID"));
    }
    let action_hash = normalize(&retry.action_hash);
    fixed_hex::<32>(&action_hash, "ENTITY_REGISTRY_ACTION_HASH")?;
    let value = json!({
        "domain":"xln/entity-registry-action-submit-attempt/v1",
        "jurisdictionName":normalize(&retry.jurisdiction_name),
        "entityId":normalize(&retry.entity_id),
        "signerId":normalize(&retry.signer_id),
        "actionHash":action_hash,
        "actionNonce":u256_value(retry.action_nonce),
        "generation":retry.generation,
        "attemptNumber":attempt_number,
    });
    Ok(hex(&Keccak256::digest(stable_json(&value)?.as_bytes())))
}

fn attempt_value(
    attempt: &DurableEntityRegistryActionAttempt,
) -> Result<Value, JSubmitLifecycleError> {
    let intent = tagged_json_from_canonical_value(
        &canonical_entity_registry_action_intent(&attempt.intent)
            .map_err(|reason| error(reason.to_string()))?,
    )
    .map_err(|reason| error(reason.to_string()))?;
    Ok(json!({
        "jurisdictionName":attempt.jurisdiction_name,
        "jTxs":[{
            "type":action_type(&attempt.intent.payload),
            "entityId":attempt.intent.entity_id,
            "data":{
                "intent":intent,
                "signerId":hex(&attempt.signer_id),
                "hankoSignature":hex(&attempt.hanko),
                "runtimeSubmitAttempt":{
                    "attemptId":attempt.attempt_id,
                    "attemptNumber":attempt.attempt_number,
                    "attemptedAt":attempt.attempted_at,
                    "generation":attempt.intent.generation,
                }
            },
            "timestamp":attempt.attempted_at,
        }]
    }))
}

fn parse_attempt(
    value: &Value,
) -> Result<DurableEntityRegistryActionAttempt, JSubmitLifecycleError> {
    let input = value
        .as_object()
        .ok_or_else(|| error("PROVIDER_PENDING_INPUT"))?;
    let jurisdiction_name = input
        .get("jurisdictionName")
        .and_then(Value::as_str)
        .ok_or_else(|| error("PROVIDER_PENDING_JURISDICTION"))?
        .to_string();
    let tx = input
        .get("jTxs")
        .and_then(Value::as_array)
        .and_then(|rows| rows.first())
        .and_then(Value::as_object)
        .ok_or_else(|| error("PROVIDER_PENDING_TX"))?;
    let kind = tx
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| error("PROVIDER_PENDING_TYPE"))?;
    let entity_id = tx
        .get("entityId")
        .and_then(Value::as_str)
        .ok_or_else(|| error("PROVIDER_PENDING_ENTITY"))?;
    let data = tx
        .get("data")
        .and_then(Value::as_object)
        .ok_or_else(|| error("PROVIDER_PENDING_DATA"))?;
    let canonical = crate::canonical_value_from_tagged_json(
        data.get("intent")
            .ok_or_else(|| error("PROVIDER_PENDING_INTENT"))?,
    )
    .map_err(|reason| error(reason.to_string()))?;
    let intent = decode_canonical_entity_registry_action_intent(&canonical)
        .map_err(|reason| error(reason.to_string()))?;
    if normalize(entity_id) != normalize(&intent.entity_id) || kind != action_type(&intent.payload)
    {
        return Err(error("PROVIDER_PENDING_INTENT_BINDING"));
    }
    let metadata = data
        .get("runtimeSubmitAttempt")
        .and_then(Value::as_object)
        .ok_or_else(|| error("PROVIDER_PENDING_ATTEMPT"))?;
    let read_u64 = |source: &Map<String, Value>, field: &str| {
        source
            .get(field)
            .and_then(Value::as_u64)
            .ok_or_else(|| error(format!("PROVIDER_PENDING_{field}")))
    };
    let attempt = DurableEntityRegistryActionAttempt {
        jurisdiction_name,
        intent,
        signer_id: fixed_hex(
            data.get("signerId")
                .and_then(Value::as_str)
                .ok_or_else(|| error("PROVIDER_PENDING_SIGNER"))?,
            "PROVIDER_PENDING_SIGNER",
        )?,
        hanko: hex::decode(
            normalize(
                data.get("hankoSignature")
                    .and_then(Value::as_str)
                    .ok_or_else(|| error("PROVIDER_PENDING_HANKO"))?,
            )
            .strip_prefix("0x")
            .ok_or_else(|| error("PROVIDER_PENDING_HANKO"))?,
        )
        .map_err(|_| error("PROVIDER_PENDING_HANKO"))?,
        attempt_id: metadata
            .get("attemptId")
            .and_then(Value::as_str)
            .ok_or_else(|| error("PROVIDER_PENDING_ATTEMPT_ID"))?
            .to_string(),
        attempt_number: read_u64(metadata, "attemptNumber")?,
        attempted_at: read_u64(metadata, "attemptedAt")?,
    };
    if read_u64(metadata, "generation")? != attempt.intent.generation {
        return Err(error("PROVIDER_PENDING_GENERATION"));
    }
    let retry = RetryEntityRegistryActionData {
        entity_id: attempt.intent.entity_id.clone(),
        signer_id: hex(&attempt.signer_id),
        jurisdiction_name: attempt.jurisdiction_name.clone(),
        action_hash: hex(&attempt.intent.action_hash),
        action_nonce: attempt.intent.action_nonce,
        generation: attempt.intent.generation,
    };
    if attempt.attempt_id
        != build_entity_registry_action_attempt_id(&retry, attempt.attempt_number)?
    {
        return Err(error("PROVIDER_PENDING_ATTEMPT_ID_MISMATCH"));
    }
    Ok(attempt)
}

pub fn decode_pending_entity_registry_attempts(
    infrastructure: &Value,
) -> Result<Vec<DurableEntityRegistryActionAttempt>, JSubmitLifecycleError> {
    let Some(rows) = infrastructure
        .as_object()
        .and_then(|value| value.get("pendingCommittedJOutbox"))
    else {
        return Ok(Vec::new());
    };
    rows.as_array()
        .ok_or_else(|| error("PENDING_ARRAY"))?
        .iter()
        .filter_map(|value| match pending_tx_type(value) {
            Ok(
                "entityRegistryTransfer"
                | "entityRegistryReleaseControlShares"
                | "entityRegistryCancelAction",
            ) => Some(parse_attempt(value)),
            Ok(_) => None,
            Err(reason) => Some(Err(reason)),
        })
        .collect()
}

fn prior_state(replica: &crate::RuntimeEntityReplica) -> Option<&Map<String, Value>> {
    replica
        .replica_metadata()
        .as_object()?
        .get("entityRegistryActionSubmitState")?
        .as_object()
}

fn matching_state<'a>(
    live: &'a crate::RuntimeEntityReplica,
    retry: &RetryEntityRegistryActionData,
) -> Option<&'a Map<String, Value>> {
    prior_state(live).filter(|local| {
        local
            .get("actionHash")
            .and_then(Value::as_str)
            .map(normalize)
            == Some(normalize(&retry.action_hash))
            && local.get("actionNonce") == Some(&u256_value(retry.action_nonce))
            && local.get("generation").and_then(Value::as_u64) == Some(retry.generation)
    })
}

fn has_pending_attempt(
    replica: &RuntimeReplica,
    retry: &RetryEntityRegistryActionData,
    signer_id: [u8; 20],
) -> Result<bool, JSubmitLifecycleError> {
    Ok(
        decode_pending_entity_registry_attempts(replica.durable.infrastructure())?
            .iter()
            .any(|attempt| {
                normalize(&attempt.jurisdiction_name) == normalize(&retry.jurisdiction_name)
                    && normalize(&attempt.intent.entity_id) == normalize(&retry.entity_id)
                    && attempt.signer_id == signer_id
                    && hex(&attempt.intent.action_hash) == normalize(&retry.action_hash)
                    && attempt.intent.action_nonce == retry.action_nonce
                    && attempt.intent.generation == retry.generation
            }),
    )
}

// A result survives the next retry in replica metadata. Only the attempt
// actually stopped before submission may bypass the normal retry interval.
fn retry_at(
    local: &Map<String, Value>,
    retry: &RetryEntityRegistryActionData,
) -> Result<u64, JSubmitLifecycleError> {
    let attempts = local
        .get("submitAttempts")
        .and_then(Value::as_u64)
        .ok_or_else(|| error("PROVIDER_ATTEMPTS"))?;
    if attempts == 0 {
        return Ok(0);
    }
    if local.get("lastResultOutcome").and_then(Value::as_str)
        == Some(EntityRegistryActionResultOutcome::EventBarrier.text())
        && local.get("lastResultAttemptId").and_then(Value::as_str)
            == Some(build_entity_registry_action_attempt_id(retry, attempts)?.as_str())
    {
        return local
            .get("lastResultAt")
            .and_then(Value::as_u64)
            .ok_or_else(|| error("PROVIDER_BARRIER_RESULT_AT"));
    }
    local
        .get("lastSubmittedAt")
        .and_then(Value::as_u64)
        .map(|last| last.saturating_add(RETRY_MS))
        .ok_or_else(|| error("PROVIDER_LAST_SUBMITTED_AT"))
}

// Live operator ticks only. Re-evaluate committed barriers after WAL replay
// or restart. An advanced chain nonce is not a pre-submit barrier.
pub(crate) fn collect_due_registry_barriers(
    replica: &RuntimeReplica,
    now: u64,
    queued: &[crate::RuntimeTx],
    can_sign: impl Fn([u8; 20]) -> bool,
) -> Result<Vec<crate::RuntimeTx>, JSubmitLifecycleError> {
    use xln_rscore_protocol::CanonicalValue;
    let mut due = Vec::new();
    for (key, state) in &replica.state.e_replicas {
        let Some(intent) = state
            .entity
            .entity_registry_action_state
            .as_ref()
            .and_then(|state| state.pending.as_ref())
        else {
            continue;
        };
        let live = replica
            .e_replicas
            .get(key)
            .ok_or_else(|| error("PROVIDER_LOCAL_REPLICA_MISSING"))?;
        let authority = &live.entity_consensus.state.authority;
        if normalize(&authority.leader_state.active_validator_id) != normalize(&key.signer_id)
            || prior_state(live)
                .and_then(|local| local.get("lastResultOutcome"))
                .and_then(Value::as_str)
                != Some(EntityRegistryActionResultOutcome::EventBarrier.text())
        {
            continue;
        }
        let Some(CanonicalValue::Object(fields)) = &authority.config.jurisdiction else {
            continue;
        };
        let Some(name) = fields.iter().find_map(|(field, value)| match value {
            CanonicalValue::String(name) if field == "name" && !name.trim().is_empty() => {
                Some(name.trim())
            }
            _ => None,
        }) else {
            continue;
        };
        let retry = RetryEntityRegistryActionData {
            entity_id: state.entity.entity_id.clone(),
            signer_id: key.signer_id.clone(),
            jurisdiction_name: name.to_owned(),
            action_hash: hex(&intent.action_hash),
            action_nonce: intent.action_nonce,
            generation: intent.generation,
        };
        let Some(local) = matching_state(live, &retry) else {
            continue;
        };
        let already_queued = |tx: &crate::RuntimeTx| {
            let crate::RuntimeTx::RetryEntityRegistryAction(data) = tx else {
                return false;
            };
            data.action_nonce == retry.action_nonce
                && data.generation == retry.generation
                && normalize(&data.jurisdiction_name) == normalize(&retry.jurisdiction_name)
                && normalize(&data.entity_id) == normalize(&retry.entity_id)
                && normalize(&data.signer_id) == normalize(&retry.signer_id)
                && normalize(&data.action_hash) == normalize(&retry.action_hash)
        };
        if local.contains_key("terminalFailure")
            || queued.iter().any(already_queued)
            || replica.mempool.pending_runtime_txs().any(already_queued)
        {
            continue;
        }
        let signer = fixed_hex(&retry.signer_id, "PROVIDER_SIGNER")?;
        if !has_pending_attempt(replica, &retry, signer)?
            && can_sign(signer)
            && now >= retry_at(local, &retry)?
        {
            due.push(crate::RuntimeTx::RetryEntityRegistryAction(retry));
        }
    }
    Ok(due)
}

pub fn apply_entity_registry_action_retry(
    replica: &mut RuntimeReplica,
    retry: &RetryEntityRegistryActionData,
    timestamp: u64,
) -> Result<Option<DurableEntityRegistryActionAttempt>, JSubmitLifecycleError> {
    let entity_id = fixed_hex(&retry.entity_id, "PROVIDER_ENTITY")?;
    let (state, live) = replica
        .entity_slot(&entity_id, &retry.signer_id)
        .ok_or_else(|| error("PROVIDER_LOCAL_REPLICA_MISSING"))?;
    if normalize(
        &live
            .entity_consensus
            .state
            .authority
            .leader_state
            .active_validator_id,
    ) != normalize(&retry.signer_id)
    {
        return Err(error("PROVIDER_NOT_ACTIVE_LEADER"));
    }
    let Some(intent) = state
        .entity
        .entity_registry_action_state
        .as_ref()
        .and_then(|value| value.pending.as_ref())
    else {
        return Ok(None);
    };
    if normalize(&intent.entity_id) != normalize(&retry.entity_id)
        || hex(&intent.action_hash) != normalize(&retry.action_hash)
        || intent.action_nonce != retry.action_nonce
        || intent.generation != retry.generation
    {
        return Ok(None);
    }
    let signer_id = fixed_hex(&retry.signer_id, "PROVIDER_SIGNER")?;
    if has_pending_attempt(replica, retry, signer_id)? {
        return Ok(None);
    }
    let previous = matching_state(live, retry);
    if let Some(local) = previous
        && (local.contains_key("terminalFailure") || timestamp < retry_at(local, retry)?)
    {
        return Ok(None);
    }
    let attempts = previous
        .and_then(|value| value.get("submitAttempts"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let attempt_number = attempts
        .checked_add(1)
        .ok_or_else(|| error("PROVIDER_ATTEMPT_OVERFLOW"))?;
    let attempt = DurableEntityRegistryActionAttempt {
        jurisdiction_name: retry.jurisdiction_name.clone(),
        intent: intent.clone(),
        signer_id,
        hanko: hanko_for_kind(live, &retry.action_hash, "entityRegistryAction")?,
        attempt_id: build_entity_registry_action_attempt_id(retry, attempt_number)?,
        attempt_number,
        attempted_at: timestamp,
    };
    let mut local = previous.cloned().unwrap_or_default();
    infrastructure_pending_mut(&mut replica.durable)?.push(attempt_value(&attempt)?);
    replica.durable.invalidate_infrastructure_digest();
    local.insert(
        "jurisdictionName".into(),
        Value::String(retry.jurisdiction_name.clone()),
    );
    local.insert(
        "actionHash".into(),
        Value::String(normalize(&retry.action_hash)),
    );
    local.insert("actionNonce".into(), u256_value(retry.action_nonce));
    local.insert(
        "generation".into(),
        safe_number(retry.generation, "PROVIDER_GENERATION")?,
    );
    local.insert(
        "submitAttempts".into(),
        safe_number(attempt_number, "PROVIDER_ATTEMPT")?,
    );
    local.insert(
        "lastSubmittedAt".into(),
        safe_number(timestamp, "PROVIDER_TIMESTAMP")?,
    );
    let (_, live) = replica
        .entity_slot_mut(&entity_id, &retry.signer_id)
        .ok_or_else(|| error("PROVIDER_LOCAL_REPLICA_MISSING"))?;
    metadata_object(live)?.insert(
        "entityRegistryActionSubmitState".into(),
        Value::Object(local),
    );
    Ok(Some(attempt))
}

pub fn encode_retry_entity_registry_action(
    value: &RetryEntityRegistryActionData,
) -> Result<Value, JSubmitLifecycleError> {
    Ok(json!({
        "type":"retryEntityRegistryAction",
        "data":{
            "entityId":normalize(&value.entity_id), "signerId":normalize(&value.signer_id),
            "jurisdictionName":value.jurisdiction_name, "actionHash":normalize(&value.action_hash),
            "actionNonce":u256_value(value.action_nonce), "generation":value.generation,
        }
    }))
}

fn decode_u256(value: &Value, field: &str) -> Result<U256, JSubmitLifecycleError> {
    let tagged = value.as_object().ok_or_else(|| error(field))?;
    if tagged.len() != 2 || tagged.get("__xlnType").and_then(Value::as_str) != Some("BigInt") {
        return Err(error(field));
    }
    U256::from_dec_str(
        tagged
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(|| error(field))?,
    )
    .map_err(|_| error(field))
}

pub(crate) fn decode_retry_entity_registry_action(
    value: &Value,
) -> Result<RetryEntityRegistryActionData, JSubmitLifecycleError> {
    let data = value
        .as_object()
        .ok_or_else(|| error("PROVIDER_RETRY_OBJECT"))?;
    const FIELDS: &[&str] = &[
        "entityId",
        "signerId",
        "jurisdictionName",
        "actionHash",
        "actionNonce",
        "generation",
    ];
    if data.len() != FIELDS.len() || data.keys().any(|key| !FIELDS.contains(&key.as_str())) {
        return Err(error("PROVIDER_RETRY_FIELDS"));
    }
    let string = |name: &str| {
        data.get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .ok_or_else(|| error(format!("PROVIDER_RETRY_{name}")))
    };
    let decoded = RetryEntityRegistryActionData {
        entity_id: string("entityId")?,
        signer_id: string("signerId")?,
        jurisdiction_name: string("jurisdictionName")?,
        action_hash: string("actionHash")?,
        action_nonce: decode_u256(
            data.get("actionNonce")
                .ok_or_else(|| error("PROVIDER_RETRY_NONCE"))?,
            "PROVIDER_RETRY_NONCE",
        )?,
        generation: data
            .get("generation")
            .and_then(Value::as_u64)
            .filter(|value| *value > 0 && *value <= 9_007_199_254_740_991)
            .ok_or_else(|| error("PROVIDER_RETRY_GENERATION"))?,
    };
    fixed_hex::<32>(&decoded.entity_id, "PROVIDER_RETRY_ENTITY")?;
    fixed_hex::<20>(&decoded.signer_id, "PROVIDER_RETRY_SIGNER")?;
    fixed_hex::<32>(&decoded.action_hash, "PROVIDER_RETRY_HASH")?;
    if decoded.action_nonce.is_zero() {
        return Err(error("PROVIDER_RETRY_NONCE"));
    }
    Ok(decoded)
}

fn validate_event_barrier(
    result: &EntityRegistryActionResultData,
) -> Result<(), JSubmitLifecycleError> {
    if result.outcome == EntityRegistryActionResultOutcome::EventBarrier
        && (result.transaction_hash.is_some() || result.adapter_failure.is_some())
    {
        return Err(error("PROVIDER_BARRIER_SUBMIT_EVIDENCE"));
    }
    Ok(())
}

fn result_value(result: &EntityRegistryActionResultData) -> Result<Value, JSubmitLifecycleError> {
    validate_event_barrier(result)?;
    let mut data = Map::from_iter([
        (
            "entityId".into(),
            Value::String(normalize(&result.entity_id)),
        ),
        (
            "signerId".into(),
            Value::String(normalize(&result.signer_id)),
        ),
        (
            "jurisdictionName".into(),
            Value::String(result.jurisdiction_name.clone()),
        ),
        (
            "actionHash".into(),
            Value::String(normalize(&result.action_hash)),
        ),
        ("actionNonce".into(), u256_value(result.action_nonce)),
        (
            "generation".into(),
            safe_number(result.generation, "PROVIDER_RESULT_GENERATION")?,
        ),
        ("attemptId".into(), Value::String(result.attempt_id.clone())),
        (
            "attemptNumber".into(),
            safe_number(result.attempt_number, "PROVIDER_RESULT_ATTEMPT")?,
        ),
        (
            "attemptedAt".into(),
            safe_number(result.attempted_at, "PROVIDER_RESULT_TIME")?,
        ),
        (
            "outcome".into(),
            Value::String(result.outcome.text().into()),
        ),
    ]);
    if let Some(message) = &result.message {
        data.insert("message".into(), Value::String(message.clone()));
    }
    if let Some(hash) = &result.transaction_hash {
        data.insert("txHash".into(), Value::String(normalize(hash)));
    }
    if let Some(failure) = &result.adapter_failure {
        data.insert(
            "adapterFailure".into(),
            json!({
                "category":failure.category, "code":failure.code, "message":failure.message,
            }),
        );
    }
    Ok(Value::Object(data))
}

pub fn encode_entity_registry_action_result(
    result: &EntityRegistryActionResultData,
) -> Result<Value, JSubmitLifecycleError> {
    Ok(json!({"type":"recordEntityRegistryActionSubmitResult", "data":result_value(result)?}))
}

pub(crate) fn decode_entity_registry_action_result(
    value: &Value,
) -> Result<EntityRegistryActionResultData, JSubmitLifecycleError> {
    let data = value
        .as_object()
        .ok_or_else(|| error("PROVIDER_RESULT_OBJECT"))?;
    let string = |name: &str| {
        data.get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .ok_or_else(|| error(format!("PROVIDER_RESULT_{name}")))
    };
    let number = |name: &str| {
        data.get(name)
            .and_then(Value::as_u64)
            .filter(|value| *value <= 9_007_199_254_740_991)
            .ok_or_else(|| error(format!("PROVIDER_RESULT_{name}")))
    };
    let adapter_failure = data
        .get("adapterFailure")
        .map(|value| {
            let value = value
                .as_object()
                .ok_or_else(|| error("PROVIDER_RESULT_FAILURE"))?;
            Ok(JAdapterFailure {
                category: value
                    .get("category")
                    .and_then(Value::as_str)
                    .ok_or_else(|| error("PROVIDER_RESULT_FAILURE_CATEGORY"))?
                    .into(),
                code: value
                    .get("code")
                    .and_then(Value::as_str)
                    .ok_or_else(|| error("PROVIDER_RESULT_FAILURE_CODE"))?
                    .into(),
                message: value
                    .get("message")
                    .and_then(Value::as_str)
                    .ok_or_else(|| error("PROVIDER_RESULT_FAILURE_MESSAGE"))?
                    .into(),
            })
        })
        .transpose()?;
    let result = EntityRegistryActionResultData {
        entity_id: string("entityId")?,
        signer_id: string("signerId")?,
        jurisdiction_name: string("jurisdictionName")?,
        action_hash: string("actionHash")?,
        action_nonce: decode_u256(
            data.get("actionNonce")
                .ok_or_else(|| error("PROVIDER_RESULT_NONCE"))?,
            "PROVIDER_RESULT_NONCE",
        )?,
        generation: number("generation")?,
        attempt_id: string("attemptId")?,
        attempt_number: number("attemptNumber")?,
        attempted_at: number("attemptedAt")?,
        outcome: EntityRegistryActionResultOutcome::parse(&string("outcome")?)?,
        message: data
            .get("message")
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| error("PROVIDER_RESULT_MESSAGE"))
            })
            .transpose()?,
        adapter_failure,
        transaction_hash: data
            .get("txHash")
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| error("PROVIDER_RESULT_TX_HASH"))
            })
            .transpose()?,
    };
    validate_event_barrier(&result)?;
    Ok(result)
}

fn remove_pending_provider_attempt(
    replica: &mut RuntimeReplica,
    attempt_id: &str,
) -> Result<bool, JSubmitLifecycleError> {
    let rows = infrastructure_pending_mut(&mut replica.durable)?;
    let matches = rows
        .iter()
        .enumerate()
        .filter_map(|(index, value)| match pending_tx_type(value) {
            Ok(
                "entityRegistryTransfer"
                | "entityRegistryReleaseControlShares"
                | "entityRegistryCancelAction",
            ) => Some(parse_attempt(value).map(|attempt| (index, attempt))),
            Ok(_) => None,
            Err(reason) => Some(Err(reason)),
        })
        .filter_map(|row| match row {
            Ok((index, attempt)) if attempt.attempt_id == attempt_id => Some(Ok(index)),
            Ok(_) => None,
            Err(reason) => Some(Err(reason)),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let [index] = matches.as_slice() else {
        return if matches.is_empty() {
            Ok(false)
        } else {
            Err(error("PROVIDER_PENDING_DUPLICATED"))
        };
    };
    rows.remove(*index);
    replica.durable.invalidate_infrastructure_digest();
    Ok(true)
}

pub fn apply_entity_registry_action_result(
    replica: &mut RuntimeReplica,
    result: &EntityRegistryActionResultData,
    timestamp: u64,
) -> Result<(), JSubmitLifecycleError> {
    let retry = RetryEntityRegistryActionData {
        entity_id: result.entity_id.clone(),
        signer_id: result.signer_id.clone(),
        jurisdiction_name: result.jurisdiction_name.clone(),
        action_hash: result.action_hash.clone(),
        action_nonce: result.action_nonce,
        generation: result.generation,
    };
    if result.attempt_id != build_entity_registry_action_attempt_id(&retry, result.attempt_number)?
    {
        return Err(error("PROVIDER_RESULT_ATTEMPT_ID_MISMATCH"));
    }
    if let Some(failure) = &result.adapter_failure {
        let expected = if failure.category == "transient" {
            EntityRegistryActionResultOutcome::TransientFailure
        } else if failure.category == "terminal" {
            EntityRegistryActionResultOutcome::TerminalFailure
        } else {
            return Err(error("PROVIDER_RESULT_FAILURE_CATEGORY"));
        };
        if result.outcome != expected
            || result.message.as_deref() != Some(failure.message.as_str())
            || failure.code.is_empty()
        {
            return Err(error("PROVIDER_RESULT_FAILURE_MISMATCH"));
        }
    }
    let fingerprint = stable_json(&result_value(result)?)?;
    let entity_id = fixed_hex(&result.entity_id, "PROVIDER_RESULT_ENTITY")?;
    let (state, live) = replica
        .entity_slot(&entity_id, &result.signer_id)
        .ok_or_else(|| error("PROVIDER_RESULT_LOCAL_REPLICA_MISSING"))?;
    let mut local = prior_state(live)
        .cloned()
        .ok_or_else(|| error("PROVIDER_RESULT_LOCAL_STATE_MISSING"))?;
    if let Some(existing) = local
        .get("resultFingerprints")
        .and_then(Value::as_object)
        .and_then(|journal| journal.get(&result.attempt_id))
        .and_then(Value::as_str)
    {
        return if existing == fingerprint {
            Ok(())
        } else {
            Err(error("PROVIDER_RESULT_DUPLICATE_CONFLICT"))
        };
    }
    let pending = decode_pending_entity_registry_attempts(replica.durable.infrastructure())?
        .into_iter()
        .filter(|attempt| attempt.attempt_id == result.attempt_id)
        .collect::<Vec<_>>();
    let [pending] = pending.as_slice() else {
        return Err(error(if pending.is_empty() {
            "PROVIDER_RESULT_PENDING_MISSING"
        } else {
            "PROVIDER_RESULT_PENDING_DUPLICATED"
        }));
    };
    if normalize(&pending.jurisdiction_name) != normalize(&result.jurisdiction_name)
        || normalize(&pending.intent.entity_id) != normalize(&result.entity_id)
        || pending.signer_id != fixed_hex(&result.signer_id, "PROVIDER_RESULT_SIGNER")?
        || pending.intent.action_hash != fixed_hex(&result.action_hash, "PROVIDER_RESULT_HASH")?
        || pending.intent.action_nonce != result.action_nonce
        || pending.intent.generation != result.generation
        || pending.attempt_number != result.attempt_number
        || pending.attempted_at != result.attempted_at
    {
        return Err(error("PROVIDER_RESULT_PENDING_CONFLICT"));
    }
    let consensus_matches = state
        .entity
        .entity_registry_action_state
        .as_ref()
        .and_then(|value| value.pending.as_ref())
        .is_some_and(|intent| {
            intent.action_hash == pending.intent.action_hash
                && intent.action_nonce == result.action_nonce
                && intent.generation == result.generation
        });
    if !consensus_matches {
        remove_pending_provider_attempt(replica, &result.attempt_id)?;
        return Ok(());
    }
    if matching_state(live, &retry).is_none()
        || local.get("submitAttempts").and_then(Value::as_u64) != Some(result.attempt_number)
        || local.get("lastSubmittedAt").and_then(Value::as_u64) != Some(result.attempted_at)
    {
        return Err(error("PROVIDER_RESULT_ATTEMPT_MISMATCH"));
    }
    let mut journal = local
        .get("resultFingerprints")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut order = local
        .get("resultFingerprintOrder")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    order.retain(|value| value.as_str() != Some(&result.attempt_id));
    order.push(Value::String(result.attempt_id.clone()));
    while order.len() > 256 {
        let removed = order
            .remove(0)
            .as_str()
            .ok_or_else(|| error("PROVIDER_RESULT_JOURNAL_ID"))?
            .to_string();
        journal.remove(&removed);
    }
    journal.insert(
        result.attempt_id.clone(),
        Value::String(fingerprint.clone()),
    );
    local.insert("resultFingerprints".into(), Value::Object(journal));
    local.insert("resultFingerprintOrder".into(), Value::Array(order));
    local.insert(
        "lastResultAttemptId".into(),
        Value::String(result.attempt_id.clone()),
    );
    local.insert(
        "lastResultAt".into(),
        safe_number(timestamp, "PROVIDER_RESULT_AT")?,
    );
    local.insert(
        "lastResultOutcome".into(),
        Value::String(result.outcome.text().into()),
    );
    local.insert("lastResultFingerprint".into(), Value::String(fingerprint));
    match result.outcome {
        EntityRegistryActionResultOutcome::Submitted
        | EntityRegistryActionResultOutcome::EventBarrier
        | EntityRegistryActionResultOutcome::Reconciled => {
            local.remove("lastFailure");
            if let Some(hash) = &result.transaction_hash {
                local.insert("txHash".into(), Value::String(normalize(hash)));
            }
        }
        EntityRegistryActionResultOutcome::TransientFailure
        | EntityRegistryActionResultOutcome::TerminalFailure => {
            let failure = json!({"message":result.message.as_deref().unwrap_or("unknown"), "failedAt":timestamp,
                "adapterFailure":result.adapter_failure.as_ref().map(|value| json!({"category":value.category,"code":value.code,"message":value.message}))});
            local.insert("lastFailure".into(), failure.clone());
            if result.outcome == EntityRegistryActionResultOutcome::TerminalFailure {
                local.insert("terminalFailure".into(), failure);
            }
        }
    }
    remove_pending_provider_attempt(replica, &result.attempt_id)?;
    let (_, live) = replica
        .entity_slot_mut(&entity_id, &result.signer_id)
        .ok_or_else(|| error("PROVIDER_RESULT_LOCAL_REPLICA_MISSING"))?;
    metadata_object(live)?.insert(
        "entityRegistryActionSubmitState".into(),
        Value::Object(local),
    );
    Ok(())
}

#[cfg(test)]
mod barrier_tests;
