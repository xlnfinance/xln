use std::collections::BTreeMap;

use serde_json::{Map, Value};
use xln_rscore_abi::{AbiValue, BodyTuple};
use xln_rscore_engine::{
    DisputeFinalizationEvidence, EntityId, JurisdictionEvent,
    canonical_dispute_finalization_evidence_hash, canonical_event_value, canonical_events_hash,
};
use xln_rscore_entity_kernel::{
    FinalizedJEventBatch, canonical_j_event_blocks, project_finalized_j_event_batch,
};

use crate::tagged_json_from_canonical_value;

use super::JWatcherError;

mod empty_rpc_ranges;
pub use empty_rpc_ranges::EmptyRpcRange;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FinalizedJHeader {
    pub j_height: u64,
    pub j_block_hash: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObserveJRange {
    pub entity_id: EntityId,
    pub signer_id: String,
    pub jurisdiction_ref: String,
    pub scanned_through_height: u64,
    pub tip_block_hash: [u8; 32],
    /// The first block of a range that the local watcher read without a gap up to `scanned_through_height`. Without
    /// it the observation proves only the blocks that it names.
    pub covered_from: Option<u64>,
    /// Blocks named without an event. Absent and empty differ in the recorded bytes.
    pub headers: Option<Vec<FinalizedJHeader>>,
    /// Scope-bound evidence stays in the WAL and validator-local history only.
    pub empty_rpc_ranges: Vec<EmptyRpcRange>,
    pub batches: Vec<FinalizedJEventBatch>,
}

fn invalid(code: impl Into<String>) -> JWatcherError {
    JWatcherError::Observation(code.into())
}

fn hex(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}
fn tuple(values: Vec<AbiValue>) -> AbiValue {
    AbiValue::Tuple(BodyTuple::from_vec(values))
}
fn integer(value: i128) -> AbiValue {
    AbiValue::Integer(value)
}

fn object<'a>(value: &'a Value, path: &str) -> Result<&'a Map<String, Value>, JWatcherError> {
    value
        .as_object()
        .ok_or_else(|| invalid(format!("OBJECT:{path}")))
}

fn array<'a>(value: &'a Value, path: &str) -> Result<&'a [Value], JWatcherError> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| invalid(format!("ARRAY:{path}")))
}

fn field<'a>(
    value: &'a Map<String, Value>,
    name: &str,
    path: &str,
) -> Result<&'a Value, JWatcherError> {
    value
        .get(name)
        .ok_or_else(|| invalid(format!("FIELD:{path}.{name}")))
}

fn exact(
    value: &Map<String, Value>,
    required: &[&str],
    optional: &[&str],
    path: &str,
) -> Result<(), JWatcherError> {
    if let Some(name) = required.iter().find(|name| !value.contains_key(**name)) {
        return Err(invalid(format!("FIELD:{path}.{name}")));
    }
    if let Some(name) = value
        .keys()
        .find(|name| !required.contains(&name.as_str()) && !optional.contains(&name.as_str()))
    {
        return Err(invalid(format!("EXTRA:{path}.{name}")));
    }
    Ok(())
}

fn text(value: &Value, path: &str) -> Result<String, JWatcherError> {
    value
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid(format!("TEXT:{path}")))
}

fn number(value: &Value, path: &str) -> Result<i128, JWatcherError> {
    value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from))
        .ok_or_else(|| invalid(format!("INTEGER:{path}")))
}

fn boolean(value: &Value, path: &str) -> Result<bool, JWatcherError> {
    value
        .as_bool()
        .ok_or_else(|| invalid(format!("BOOL:{path}")))
}

fn bytes(value: &Value, path: &str) -> Result<AbiValue, JWatcherError> {
    let value = text(value, path)?;
    let body = value
        .strip_prefix("0x")
        .ok_or_else(|| invalid(format!("HEX:{path}")))?;
    let decoded = hex::decode(body).map_err(|_| invalid(format!("HEX:{path}")))?;
    if hex(&decoded) != value {
        return Err(invalid(format!("HEX_CANONICAL:{path}")));
    }
    Ok(AbiValue::Bytes(decoded))
}

fn bigint(value: &Value, path: &str) -> Result<AbiValue, JWatcherError> {
    let value = match value {
        Value::String(value) => value.clone(),
        Value::Object(value)
            if value.get("__xlnType").and_then(Value::as_str) == Some("BigInt") =>
        {
            text(field(value, "value", path)?, path)?
        }
        _ => return Err(invalid(format!("BIGINT:{path}"))),
    };
    value
        .parse::<num_bigint::BigInt>()
        .map_err(|_| invalid(format!("BIGINT:{path}")))?;
    Ok(AbiValue::Text(value))
}

/// Decode one TypeScript `Int512 { high, low }` limb pair into the flat signed
/// integer the Rust ProofBody stores. `validateProofBody` writes every offdelta
/// through `encodeInt512`, so a flat integer here is a retired shape.
fn int512(value: &Value, path: &str) -> Result<AbiValue, JWatcherError> {
    let object = object(value, path)?;
    exact(object, &["high", "low"], &[], path)?;
    let limb = |name: &str| -> Result<num_bigint::BigInt, JWatcherError> {
        let AbiValue::Text(text) = bigint(field(object, name, path)?, path)? else {
            return Err(invalid(format!("BIGINT:{path}.{name}")));
        };
        text.parse::<num_bigint::BigInt>()
            .map_err(|_| invalid(format!("BIGINT:{path}.{name}")))
    };
    let word = num_bigint::BigInt::from(1_u8) << 256_u32;
    let high = limb("high")?;
    let low = limb("low")?;
    if low.sign() == num_bigint::Sign::Minus || low >= word {
        return Err(invalid(format!("INT512_LOW:{path}")));
    }
    if high.to_signed_bytes_be().len() > 32 {
        return Err(invalid(format!("INT512_HIGH:{path}")));
    }
    Ok(AbiValue::Text(((high << 256_u32) + low).to_string()))
}

fn optional(
    value: Option<&Value>,
    map: impl FnOnce(&Value) -> Result<AbiValue, JWatcherError>,
) -> Result<AbiValue, JWatcherError> {
    value.map_or(Ok(AbiValue::Nil), map)
}

fn metadata(event: &Map<String, Value>, path: &str) -> Result<AbiValue, JWatcherError> {
    Ok(tuple(vec![
        optional(event.get("blockNumber"), |v| Ok(integer(number(v, path)?)))?,
        optional(event.get("blockHash"), |v| bytes(v, path))?,
        optional(event.get("transactionHash"), |v| bytes(v, path))?,
        optional(event.get("logIndex"), |v| Ok(integer(number(v, path)?)))?,
        optional(event.get("eventIndex"), |v| Ok(integer(number(v, path)?)))?,
    ]))
}

fn proof_body(value: &Value, path: &str) -> Result<AbiValue, JWatcherError> {
    let value = object(value, path)?;
    exact(
        value,
        &[
            "watchSeed",
            "leftResponseSeconds",
            "rightResponseSeconds",
            "offdeltas",
            "tokenIds",
            "transformers",
        ],
        &[],
        path,
    )?;
    let bigs = |name: &str| -> Result<AbiValue, JWatcherError> {
        Ok(tuple(
            array(field(value, name, path)?, path)?
                .iter()
                .map(|v| bigint(v, path))
                .collect::<Result<Vec<_>, _>>()?,
        ))
    };
    // TypeScript keeps each signed ProofBody offset as the Solidity
    // `Int512 { int256 high; uint256 low }` tuple (`encodeInt512`), so the
    // durable observation row carries two limbs, never a flat integer.
    let offdeltas = tuple(
        array(field(value, "offdeltas", path)?, path)?
            .iter()
            .map(|v| int512(v, path))
            .collect::<Result<Vec<_>, _>>()?,
    );
    let transformers = array(field(value, "transformers", path)?, path)?
        .iter()
        .map(|raw| {
            let row = object(raw, path)?;
            exact(
                row,
                &["transformerAddress", "encodedBatch", "allowances"],
                &[],
                path,
            )?;
            let allowances = array(field(row, "allowances", path)?, path)?
                .iter()
                .map(|raw| {
                    let allowance = object(raw, path)?;
                    exact(
                        allowance,
                        &["deltaIndex", "rightAllowance", "leftAllowance"],
                        &[],
                        path,
                    )?;
                    Ok(tuple(vec![
                        bigint(&allowance["deltaIndex"], path)?,
                        bigint(&allowance["rightAllowance"], path)?,
                        bigint(&allowance["leftAllowance"], path)?,
                    ]))
                })
                .collect::<Result<Vec<_>, JWatcherError>>()?;
            Ok(tuple(vec![
                AbiValue::Text(text(&row["transformerAddress"], path)?),
                AbiValue::Text(text(&row["encodedBatch"], path)?),
                tuple(allowances),
            ]))
        })
        .collect::<Result<Vec<_>, JWatcherError>>()?;
    Ok(tuple(vec![
        AbiValue::Text(text(&value["watchSeed"], path)?),
        integer(number(&value["leftResponseSeconds"], path)?),
        integer(number(&value["rightResponseSeconds"], path)?),
        offdeltas,
        bigs("tokenIds")?,
        tuple(transformers),
    ]))
}

fn event_abi(value: &Value, path: &str) -> Result<AbiValue, JWatcherError> {
    let event = object(value, path)?;
    exact(
        event,
        &["type", "data"],
        &[
            "blockNumber",
            "blockHash",
            "transactionHash",
            "logIndex",
            "eventIndex",
        ],
        path,
    )?;
    let kind = text(&event["type"], path)?;
    let data = object(&event["data"], path)?;
    let t = |name: &str| -> Result<AbiValue, JWatcherError> {
        Ok(AbiValue::Text(text(field(data, name, path)?, path)?))
    };
    let b = |name: &str| bytes(field(data, name, path)?, path);
    let n = |name: &str| -> Result<AbiValue, JWatcherError> {
        Ok(integer(number(field(data, name, path)?, path)?))
    };
    let big = |name: &str| bigint(field(data, name, path)?, path);
    let flag = |name: &str| -> Result<AbiValue, JWatcherError> {
        Ok(AbiValue::Bool(boolean(field(data, name, path)?, path)?))
    };
    let opt_n = |name: &str| optional(data.get(name), |v| Ok(integer(number(v, path)?)));
    let opt_big = |name: &str| optional(data.get(name), |v| bigint(v, path));
    let meta = metadata(event, path)?;
    let mut row = vec![
        integer(match kind.as_str() {
            "AccountSettled" => 0,
            "FoundationBootstrapped" => 1,
            "EntityRegistered" => 2,
            "BoardActivated" => 3,
            "ReserveUpdated" => 4,
            "ExternalWalletSnapshot" => 5,
            "ExternalWalletDelta" => 6,
            "SecretRevealed" => 7,
            "HankoBatchProcessed" => 8,
            "EntityProviderActionExecuted" => 9,
            "EntityProviderActionCancelled" => 10,
            "DebtCreated" => 11,
            "DisputeStarted" => 12,
            "DisputeFinalized" => 13,
            "CounterDisputeRegistered" => 14,
            "HashLadderRevealRegistered" => 15,
            "DebtEnforced" => 16,
            "DebtForgiven" => 17,
            _ => return Err(invalid(format!("EVENT_KIND:{kind}"))),
        }),
        meta,
    ];
    match kind.as_str() {
        "AccountSettled" => row.extend([
            b("leftEntity")?,
            b("rightEntity")?,
            n("tokenId")?,
            big("leftReserve")?,
            big("rightReserve")?,
            big("collateral")?,
            big("ondelta")?,
            n("nonce")?,
        ]),
        "FoundationBootstrapped" => row.extend([
            b("recipient")?,
            b("boardHash")?,
            big("controlTokenId")?,
            big("dividendTokenId")?,
        ]),
        "EntityRegistered" => row.extend([b("entityId")?, big("entityNumber")?, b("boardHash")?]),
        "BoardActivated" => row.extend([
            b("entityId")?,
            b("previousBoardHash")?,
            b("newBoardHash")?,
            big("previousBoardValidUntil")?,
            big("boardEpoch")?,
        ]),
        "ReserveUpdated" => row.extend([t("entity")?, n("tokenId")?, big("newBalance")?]),
        "ExternalWalletSnapshot" => {
            let balances = data.get("tokenBalances").map_or(Ok(Vec::new()), |v| {
                array(v, path)?
                    .iter()
                    .map(|raw| {
                        let item = object(raw, path)?;
                        exact(item, &["tokenAddress", "balance"], &["tokenId"], path)?;
                        Ok(tuple(vec![
                            bytes(&item["tokenAddress"], path)?,
                            optional(item.get("tokenId"), |v| Ok(integer(number(v, path)?)))?,
                            bigint(&item["balance"], path)?,
                        ]))
                    })
                    .collect::<Result<Vec<_>, JWatcherError>>()
            })?;
            let allowances = data.get("allowances").map_or(Ok(Vec::new()), |v| {
                array(v, path)?
                    .iter()
                    .map(|raw| {
                        let item = object(raw, path)?;
                        exact(item, &["tokenAddress", "spender", "allowance"], &[], path)?;
                        Ok(tuple(vec![
                            bytes(&item["tokenAddress"], path)?,
                            bytes(&item["spender"], path)?,
                            bigint(&item["allowance"], path)?,
                        ]))
                    })
                    .collect::<Result<Vec<_>, JWatcherError>>()
            })?;
            row.extend([
                t("entityId")?,
                b("owner")?,
                opt_big("nativeBalance")?,
                tuple(balances),
                tuple(allowances),
            ]);
        }
        "ExternalWalletDelta" => row.extend([
            t("entityId")?,
            b("owner")?,
            b("tokenAddress")?,
            opt_n("tokenId")?,
            opt_big("balanceDelta")?,
            optional(data.get("spender"), |v| bytes(v, path))?,
            opt_big("allowance")?,
        ]),
        "SecretRevealed" => row.extend([t("hashlock")?, t("revealer")?, t("secret")?]),
        "HankoBatchProcessed" => row.extend([b("entityId")?, b("batchHash")?, n("nonce")?]),
        "EntityProviderActionExecuted" => row.extend([
            b("entityId")?,
            big("actionNonce")?,
            b("actionHash")?,
            n("actionKind")?,
        ]),
        "EntityProviderActionCancelled" => row.extend([
            b("entityId")?,
            big("actionNonce")?,
            b("cancelledActionHash")?,
            n("cancelledActionKind")?,
            b("cancelHash")?,
        ]),
        "DebtCreated" => row.extend([
            t("debtor")?,
            t("creditor")?,
            n("tokenId")?,
            big("amount")?,
            n("debtIndex")?,
            big("debtSeq")?,
        ]),
        "DisputeStarted" => row.extend([
            t("sender")?,
            t("counterentity")?,
            big("nonce")?,
            flag("proposerIsLeft")?,
            t("proofbodyHash")?,
            b("watchSeed")?,
            b("starterInitialArguments")?,
            b("starterCounterArguments")?,
            b("starterCounterProofCommitment")?,
            proof_body(field(data, "initialProofbody", path)?, path)?,
            n("disputeTimeout")?,
            n("disputeStartTimestamp")?,
            n("leftResponseSeconds")?,
            n("rightResponseSeconds")?,
            opt_n("batchNonce")?,
        ]),
        "DisputeFinalized" => row.extend([
            t("sender")?,
            t("counterentity")?,
            big("initialNonce")?,
            t("initialProofbodyHash")?,
            t("finalProofbodyHash")?,
            t("finalizationEvidenceHash")?,
            proof_body(field(data, "finalProofbody", path)?, path)?,
            opt_n("batchNonce")?,
        ]),
        "CounterDisputeRegistered" => row.extend([
            t("sender")?,
            t("counterentity")?,
            n("nonce")?,
            flag("proposerIsLeft")?,
            b("proofbodyHash")?,
            proof_body(field(data, "counterProofbody", path)?, path)?,
        ]),
        "HashLadderRevealRegistered" => row.extend([
            t("entity")?,
            t("counterpartyEntity")?,
            b("ladderHash")?,
            n("fillRatio")?,
            b("fullSecret")?,
            tuple(
                array(field(data, "reveals", path)?, path)?
                    .iter()
                    .map(|v| bytes(v, path))
                    .collect::<Result<Vec<_>, _>>()?,
            ),
            flag("targetRole")?,
            n("revealedAt")?,
        ]),
        "DebtEnforced" => row.extend([
            t("debtor")?,
            t("creditor")?,
            n("tokenId")?,
            big("amountPaid")?,
            big("remainingAmount")?,
            n("newDebtIndex")?,
        ]),
        "DebtForgiven" => row.extend([
            t("debtor")?,
            t("creditor")?,
            n("tokenId")?,
            big("amountForgiven")?,
            n("debtIndex")?,
        ]),
        _ => unreachable!(),
    }
    Ok(tuple(row))
}

fn decode_event(value: &Value, path: &str) -> Result<JurisdictionEvent, JWatcherError> {
    let wire = event_abi(value, path)?;
    let event = xln_rscore_batch::decode_jurisdiction_event(&wire)
        .map_err(|error| invalid(error.to_string()))?;
    let canonical = tagged_json_from_canonical_value(
        &canonical_event_value(&event).map_err(|error| invalid(error.to_string()))?,
    )
    .map_err(|error| invalid(error.to_string()))?;
    if &canonical != value {
        return Err(invalid(format!("EVENT_NON_CANONICAL:{path}")));
    }
    Ok(event)
}

fn evidence_json(value: &DisputeFinalizationEvidence) -> Value {
    serde_json::json!({
        "sender":value.sender,"counterentity":value.counterentity,"initialNonce":value.initial_nonce,
        "finalNonce":value.final_nonce,"initialProofbodyHash":value.initial_proofbody_hash,
        "finalProofbodyHash":value.final_proofbody_hash,"proposerIsLeft":value.proposer_is_left,
        "leftArguments":value.left_arguments,"rightArguments":value.right_arguments,
        "startedByLeft":value.started_by_left,"sig":value.sig,
    })
}

fn decode_evidence(
    value: &Value,
    path: &str,
) -> Result<DisputeFinalizationEvidence, JWatcherError> {
    let value = object(value, path)?;
    exact(
        value,
        &[
            "sender",
            "counterentity",
            "initialNonce",
            "finalNonce",
            "initialProofbodyHash",
            "finalProofbodyHash",
            "proposerIsLeft",
            "leftArguments",
            "rightArguments",
            "startedByLeft",
            "sig",
        ],
        &[],
        path,
    )?;
    Ok(DisputeFinalizationEvidence {
        sender: text(&value["sender"], path)?,
        counterentity: text(&value["counterentity"], path)?,
        initial_nonce: text(&value["initialNonce"], path)?,
        final_nonce: text(&value["finalNonce"], path)?,
        initial_proofbody_hash: text(&value["initialProofbodyHash"], path)?,
        final_proofbody_hash: text(&value["finalProofbodyHash"], path)?,
        proposer_is_left: boolean(&value["proposerIsLeft"], path)?,
        left_arguments: text(&value["leftArguments"], path)?,
        right_arguments: text(&value["rightArguments"], path)?,
        started_by_left: boolean(&value["startedByLeft"], path)?,
        sig: text(&value["sig"], path)?,
    })
}

pub fn encode_observe_j_range(value: &ObserveJRange) -> Result<Value, JWatcherError> {
    value.validate_empty_rpc_ranges()?;
    let blocks =
        canonical_j_event_blocks(&value.batches).map_err(|error| invalid(error.to_string()))?;
    let blocks = blocks
        .iter()
        .map(|block| -> Result<Value, JWatcherError> {
            let events = block
                .events
                .iter()
                .map(|event| {
                    tagged_json_from_canonical_value(
                        &canonical_event_value(event)
                            .map_err(|e: xln_rscore_engine::StateError| invalid(e.to_string()))?,
                    )
                    .map_err(|e| invalid(e.to_string()))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let evidence = block
                .dispute_finalization_evidence
                .iter()
                .map(evidence_json)
                .collect::<Vec<_>>();
            let mut object = Map::from_iter([
                (
                    "jurisdictionRef".into(),
                    Value::String(value.jurisdiction_ref.clone()),
                ),
                ("jHeight".into(), Value::Number(block.j_height.into())),
                ("jBlockHash".into(), Value::String(hex(&block.j_block_hash))),
                ("eventsHash".into(), Value::String(hex(&block.events_hash))),
                ("events".into(), Value::Array(events)),
            ]);
            if !evidence.is_empty() {
                object.insert("disputeFinalizationEvidence".into(), Value::Array(evidence));
                object.insert(
                    "disputeFinalizationEvidenceHash".into(),
                    Value::String(hex(&block.dispute_finalization_evidence_hash)),
                );
            }
            Ok(Value::Object(object))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut encoded = Map::from_iter([
        ("entityId".into(), Value::String(value.entity_id.as_hex())),
        ("signerId".into(), Value::String(value.signer_id.clone())),
        (
            "jurisdictionRef".into(),
            Value::String(value.jurisdiction_ref.clone()),
        ),
        (
            "scannedThroughHeight".into(),
            Value::from(value.scanned_through_height),
        ),
        (
            "tipBlockHash".into(),
            Value::String(hex(&value.tip_block_hash)),
        ),
        ("blocks".into(), Value::Array(blocks)),
    ]);
    if let Some(covered_from) = value.covered_from {
        encoded.insert("coveredFrom".into(), Value::from(covered_from));
    }
    EmptyRpcRange::write(&mut encoded, &value.empty_rpc_ranges);
    if let Some(headers) = &value.headers {
        encoded.insert(
            "headers".into(),
            Value::Array(
                headers
                    .iter()
                    .map(|header| {
                        serde_json::json!({
                            "jHeight": header.j_height,
                            "jBlockHash": hex(&header.j_block_hash),
                        })
                    })
                    .collect(),
            ),
        );
    }
    Ok(Value::Object(encoded))
}

pub fn decode_observe_j_range(value: &Value) -> Result<ObserveJRange, JWatcherError> {
    let data = object(value, "observeJRange")?;
    exact(
        data,
        &[
            "entityId",
            "signerId",
            "jurisdictionRef",
            "scannedThroughHeight",
            "tipBlockHash",
            "blocks",
        ],
        &["headers", "coveredFrom", "emptyRpcRanges"],
        "observeJRange",
    )?;
    let entity_id = EntityId::parse(&text(&data["entityId"], "entityId")?)
        .map_err(|e| invalid(e.to_string()))?;
    let signer_id = text(&data["signerId"], "signerId")?;
    let jurisdiction_ref = text(&data["jurisdictionRef"], "jurisdictionRef")?;
    let scanned_through_height = u64::try_from(number(
        &data["scannedThroughHeight"],
        "scannedThroughHeight",
    )?)
    .map_err(|_| invalid("SCANNED_HEIGHT"))?;
    let tip_block_hash = match bytes(&data["tipBlockHash"], "tipBlockHash")? {
        AbiValue::Bytes(v) => v.try_into().map_err(|_| invalid("TIP_HASH"))?,
        _ => unreachable!(),
    };
    let covered_from = data
        .get("coveredFrom")
        .map(|value| {
            u64::try_from(number(value, "coveredFrom")?)
                .ok()
                .filter(|from| (1..=scanned_through_height).contains(from))
                .ok_or_else(|| invalid("COVERED_FROM"))
        })
        .transpose()?;
    let headers = data
        .get("headers")
        .map(|raw| {
            array(raw, "headers")?
                .iter()
                .enumerate()
                .map(|(index, raw)| {
                    let path = format!("headers[{index}]");
                    let row = object(raw, &path)?;
                    exact(row, &["jHeight", "jBlockHash"], &[], &path)?;
                    let hash = match bytes(&row["jBlockHash"], &path)? {
                        AbiValue::Bytes(v) => v.try_into().map_err(|_| invalid("HEADER_HASH"))?,
                        _ => unreachable!(),
                    };
                    Ok(FinalizedJHeader {
                        j_height: u64::try_from(number(&row["jHeight"], &path)?)
                            .map_err(|_| invalid("HEADER_HEIGHT"))?,
                        j_block_hash: hash,
                    })
                })
                .collect::<Result<Vec<_>, JWatcherError>>()
        })
        .transpose()?;
    let mut batches = Vec::new();
    for (index, raw) in array(&data["blocks"], "blocks")?.iter().enumerate() {
        let path = format!("blocks[{index}]");
        let block = object(raw, &path)?;
        exact(
            block,
            &[
                "jurisdictionRef",
                "jHeight",
                "jBlockHash",
                "eventsHash",
                "events",
            ],
            &[
                "disputeFinalizationEvidence",
                "disputeFinalizationEvidenceHash",
            ],
            &path,
        )?;
        if text(&block["jurisdictionRef"], &path)? != jurisdiction_ref {
            return Err(invalid("BLOCK_JURISDICTION"));
        }
        let j_height = u64::try_from(number(&block["jHeight"], &path)?)
            .map_err(|_| invalid("BLOCK_HEIGHT"))?;
        let j_block_hash = match bytes(&block["jBlockHash"], &path)? {
            AbiValue::Bytes(v) => v.try_into().map_err(|_| invalid("BLOCK_HASH"))?,
            _ => unreachable!(),
        };
        let events = array(&block["events"], &path)?
            .iter()
            .enumerate()
            .map(|(i, v)| decode_event(v, &format!("{path}.events[{i}]")))
            .collect::<Result<Vec<_>, _>>()?;
        let expected_events_hash: [u8; 32] = match bytes(&block["eventsHash"], &path)? {
            AbiValue::Bytes(v) => v.try_into().map_err(|_| invalid("EVENTS_HASH"))?,
            _ => unreachable!(),
        };
        if canonical_events_hash(&events).map_err(|e| invalid(e.to_string()))?
            != expected_events_hash
        {
            return Err(invalid("EVENTS_HASH_MISMATCH"));
        }
        let evidence = block
            .get("disputeFinalizationEvidence")
            .map_or(Ok(Vec::new()), |raw| {
                array(raw, &path)?
                    .iter()
                    .enumerate()
                    .map(|(i, v)| decode_evidence(v, &format!("{path}.evidence[{i}]")))
                    .collect::<Result<Vec<_>, _>>()
            })?;
        if evidence.is_empty() {
            if block.contains_key("disputeFinalizationEvidenceHash") {
                return Err(invalid("EMPTY_EVIDENCE_HASH"));
            }
        } else {
            let expected: [u8; 32] = match bytes(
                field(block, "disputeFinalizationEvidenceHash", &path)?,
                &path,
            )? {
                AbiValue::Bytes(v) => v.try_into().map_err(|_| invalid("EVIDENCE_HASH"))?,
                _ => unreachable!(),
            };
            if canonical_dispute_finalization_evidence_hash(&evidence)
                .map_err(|e| invalid(e.to_string()))?
                != expected
            {
                return Err(invalid("EVIDENCE_HASH_MISMATCH"));
            }
        }
        batches.push(
            project_finalized_j_event_batch(&entity_id, j_height, j_block_hash, events, evidence)
                .map_err(|e| invalid(e.to_string()))?,
        );
    }
    // A header may skip empty blocks, but no height may have two hashes.
    let mut hashes = BTreeMap::from([(scanned_through_height, tip_block_hash)]);
    let headers_and_events = headers
        .iter()
        .flatten()
        .map(|header| (header.j_height, header.j_block_hash))
        .chain(
            batches
                .iter()
                .map(|batch| (batch.j_height, batch.j_block_hash)),
        );
    for (height, hash) in headers_and_events {
        if !(1..=scanned_through_height).contains(&height)
            || *hashes.entry(height).or_insert(hash) != hash
        {
            return Err(invalid(format!("BLOCK_HASH_CONFLICT:{height}")));
        }
    }
    let observation = ObserveJRange {
        entity_id,
        signer_id,
        jurisdiction_ref,
        scanned_through_height,
        tip_block_hash,
        covered_from,
        headers,
        empty_rpc_ranges: EmptyRpcRange::read(data)?,
        batches,
    };
    observation.validate_empty_rpc_ranges()?;
    Ok(observation)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn wire() -> Value {
        json!({
            "entityId": format!("0x{}", "11".repeat(32)),
            "signerId": format!("0x{}", "22".repeat(20)),
            "jurisdictionRef": format!("stack:31337:0x{}", "33".repeat(20)),
            "scannedThroughHeight": 7,
            "tipBlockHash": format!("0x{}", "44".repeat(32)),
            "blocks": [],
        })
    }

    fn range(from: u64, to: u64) -> Value {
        json!({"from": from, "to": to, "scopeHash": format!("0x{}", "ab".repeat(32))})
    }

    #[test]
    fn empty_rpc_ranges_require_coverage_from_the_same_page() {
        let mut data = wire();
        data["emptyRpcRanges"] = json!([range(5, 6), range(7, 7)]);
        let decoded =
            |v: &Value| decode_observe_j_range(v).and_then(|r| encode_observe_j_range(&r));
        assert!(decoded(&data).is_err());
        data["coveredFrom"] = json!(6);
        assert!(decoded(&data).is_err());
        data["coveredFrom"] = json!(5);
        assert_eq!(decoded(&data).unwrap(), data);
        data.as_object_mut().unwrap().remove("coveredFrom");
        let header = |h| json!({"jHeight": h, "jBlockHash": data["tipBlockHash"]});
        let headers = json!([header(5), header(5), header(6), header(7)]);
        data["headers"] = headers;
        assert_eq!(decoded(&data).unwrap(), data);
        data["headers"].as_array_mut().unwrap().pop();
        assert!(decoded(&data).is_err(), "tip cannot replace a dense header");
    }

    #[test]
    fn malformed_empty_rpc_ranges_are_rejected() {
        let mut data = wire();
        data["coveredFrom"] = json!(1);
        for ranges in [
            Value::Null,
            json!([]),
            json!({}),
            json!([range(0, 3)]),
            json!([range(2, 1)]),
            json!([range(1, 8)]),
            json!([range(1, 2), range(2, 3)]),
            json!([range(2, 2), range(1, 1)]),
        ] {
            data["emptyRpcRanges"] = ranges;
            assert!(decode_observe_j_range(&data).is_err(), "{data}");
        }
        for (field, value) in [
            ("to", json!(1.5)),
            ("from", json!("1")),
            ("extra", json!(true)),
            ("scopeHash", json!("0xf")),
            ("scopeHash", json!(format!("0x{}", "AB".repeat(32)))),
        ] {
            data["emptyRpcRanges"] = json!([range(1, 2)]);
            data["emptyRpcRanges"][0][field] = value;
            assert!(decode_observe_j_range(&data).is_err(), "{data}");
        }
        data["scannedThroughHeight"] = json!(9_007_199_254_740_992_u64);
        data["emptyRpcRanges"] = json!([range(1, 7)]);
        assert!(decode_observe_j_range(&data).is_err());
    }

    #[test]
    fn optional_fields_keep_their_recorded_bytes() {
        let header = json!({"jHeight": 3, "jBlockHash": format!("0x{}", "55".repeat(32))});
        for (covered_from, headers) in [
            (None, None),
            (Some(json!(1)), None),
            (None, Some(json!([]))),
            (Some(json!(7)), Some(json!([header]))),
        ] {
            let mut value = wire();
            if let Some(covered_from) = covered_from {
                value["coveredFrom"] = covered_from;
            }
            if let Some(headers) = headers {
                value["headers"] = headers;
            }
            let decoded = decode_observe_j_range(&value).expect("observation");
            assert_eq!(encode_observe_j_range(&decoded).expect("encoded"), value);
        }
    }

    #[test]
    fn a_range_starts_inside_itself_and_a_height_has_one_hash() {
        let header = |height: u64| json!([{"jHeight": height, "jBlockHash": format!("0x{}", "55".repeat(32))}]);
        for (field, value) in [
            ("coveredFrom", json!(0)),
            ("coveredFrom", json!(8)),
            ("headers", header(0)),
            ("headers", header(7)),
            ("headers", header(8)),
        ] {
            let mut observation = wire();
            observation[field] = value.clone();
            assert!(
                decode_observe_j_range(&observation).is_err(),
                "{field}: {value}"
            );
        }
    }
}
