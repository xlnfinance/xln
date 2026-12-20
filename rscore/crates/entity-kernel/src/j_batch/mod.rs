pub(crate) mod broadcast;
mod target_reveal;
pub use target_reveal::{
    hash_hash_ladder_reveal, hash_source_reveal, hash_target_reveal, target_reveal_calldata,
};
mod decode;
mod encode;
pub(crate) mod recovery;
mod reserve;
mod schema;
mod scrub;
mod superseded;
mod types;
mod value;

use ethabi::ethereum_types::U256;
use num_bigint::Sign;
use thiserror::Error;
use xln_rscore_protocol::hex_util::{decode_hex_array_ascii, decode_hex_bytes_ascii};

pub use decode::{decode_final_dispute_token, decode_j_batch, decode_proof_body};
pub(crate) use encode::{
    MAX_BATCH_OPS, MAX_COUNTER_DISPUTES, MAX_DISPUTE_STARTS, MAX_HASH_LADDER_REGISTRATIONS,
    MAX_R2C_PAIRS, MAX_R2C_PAIRS_TOTAL, MAX_SECRET_REVEALS, MAX_SETTLEMENTS,
    encoded_batch_too_large,
};
pub use encode::{encode_j_batch, encode_proof_body};
pub(crate) use reserve::draft_free_reserves;
pub use reserve::{
    DraftBatchReserveIssue, DraftBatchReserveOpType, DraftBatchReserveSimulation, LockedOwnControl,
    simulate_draft_batch_reserve_availability,
    simulate_draft_batch_reserve_availability_with_control,
};
pub use schema::final_dispute as final_dispute_param;
pub(crate) use scrub::{
    drop_refused_ops, has_refused_sent_batch, has_refused_sent_batch_ops,
    prune_empty_recovery_batches, scrub_counter_disputes_for_active_start,
    scrub_counter_disputes_for_counterparty, scrub_counter_disputes_superseded_by_observed,
    scrub_dispute_finalizations_for_counterparty, scrub_dispute_starts_for_counterparty,
    scrub_settlement_ops_for_counterparty, scrub_source_registrations_for_counterparty,
};
pub(crate) use superseded::{restore_mined_batch, supersede_sent_batch};
pub use types::*;
pub use value::{
    canonical_j_batch, canonical_j_batch_state, decode_canonical_j_batch,
    decode_canonical_j_batch_state,
};

pub(crate) fn nonnegative_u256(
    value: &num_bigint::BigInt,
    field: &'static str,
) -> Result<U256, JBatchError> {
    if value.sign() == Sign::Minus {
        return Err(JBatchError::Abi(format!("{field}:negative")));
    }
    let (_, bytes) = value.to_bytes_be();
    if bytes.len() > 32 {
        return Err(JBatchError::Abi(format!("{field}:width")));
    }
    Ok(U256::from_big_endian(&bytes))
}

/// Lossless projection of the one Account-owned ProofBody into the Depository
/// batch type.  Both the signed hash and J submission consume the same value;
/// Entity must never rebuild transformer clauses independently.
pub fn proof_body_from_engine(
    body: xln_rscore_engine::DisputeProofBody,
) -> Result<ProofBody, JBatchError> {
    Ok(ProofBody {
        watch_seed: body.watch_seed,
        left_response_seconds: body.left_response_seconds,
        right_response_seconds: body.right_response_seconds,
        offdeltas: body.offdeltas,
        token_ids: body.token_ids.into_iter().map(U256::from).collect(),
        transformers: body
            .transformers
            .into_iter()
            .map(|clause| {
                Ok(TransformerClause {
                    transformer_address: clause.transformer_address,
                    encoded_batch: clause.encoded_batch,
                    allowances: clause
                        .allowances
                        .into_iter()
                        .map(|allowance| {
                            Ok(Allowance {
                                delta_index: U256::from(allowance.delta_index),
                                right_allowance: nonnegative_u256(
                                    &allowance.right_allowance,
                                    "rightAllowance",
                                )?,
                                left_allowance: nonnegative_u256(
                                    &allowance.left_allowance,
                                    "leftAllowance",
                                )?,
                            })
                        })
                        .collect::<Result<Vec<_>, JBatchError>>()?,
                })
            })
            .collect::<Result<Vec<_>, JBatchError>>()?,
    })
}

fn fixed_hex<const N: usize>(value: &str, field: &'static str) -> Result<[u8; N], JBatchError> {
    decode_hex_array_ascii(value).ok_or_else(|| JBatchError::Abi(format!("{field}:hex")))
}

fn hex_bytes(value: &str, field: &'static str) -> Result<Vec<u8>, JBatchError> {
    decode_hex_bytes_ascii(value).ok_or_else(|| JBatchError::Abi(format!("{field}:hex")))
}

/// Canonical watcher/replay projection of the same Depository `ProofBody`.
/// The event type stores boundary strings; after this one conversion both the
/// event and the resident Account are hashed by `encode_proof_body` below.
pub fn proof_body_from_j_event(
    body: &xln_rscore_engine::ProofBody,
) -> Result<ProofBody, JBatchError> {
    Ok(ProofBody {
        watch_seed: fixed_hex(&body.watch_seed, "watchSeed")?,
        left_response_seconds: u32::try_from(body.left_response_seconds)
            .map_err(|_| JBatchError::Abi("leftResponseSeconds:width".into()))?,
        right_response_seconds: u32::try_from(body.right_response_seconds)
            .map_err(|_| JBatchError::Abi("rightResponseSeconds:width".into()))?,
        offdeltas: body.offdeltas.clone(),
        token_ids: body
            .token_ids
            .iter()
            .map(|value| nonnegative_u256(value, "tokenId"))
            .collect::<Result<Vec<_>, _>>()?,
        transformers: body
            .transformers
            .iter()
            .map(|clause| {
                Ok(TransformerClause {
                    transformer_address: fixed_hex(
                        &clause.transformer_address,
                        "transformerAddress",
                    )?,
                    encoded_batch: hex_bytes(&clause.encoded_batch, "encodedBatch")?,
                    allowances: clause
                        .allowances
                        .iter()
                        .map(|allowance| {
                            Ok(Allowance {
                                delta_index: nonnegative_u256(
                                    &allowance.delta_index,
                                    "deltaIndex",
                                )?,
                                right_allowance: nonnegative_u256(
                                    &allowance.right_allowance,
                                    "rightAllowance",
                                )?,
                                left_allowance: nonnegative_u256(
                                    &allowance.left_allowance,
                                    "leftAllowance",
                                )?,
                            })
                        })
                        .collect::<Result<Vec<_>, JBatchError>>()?,
                })
            })
            .collect::<Result<Vec<_>, JBatchError>>()?,
    })
}

pub fn proof_body_hash(body: &ProofBody) -> Result<[u8; 32], JBatchError> {
    use sha3::{Digest, Keccak256};
    Ok(Keccak256::digest(encode_proof_body(body)?).into())
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum JSubmitError {
    #[error("RSCORE_J_BATCH:{0}")]
    Batch(&'static str),
    #[error("RSCORE_J_ABI:{0}")]
    Abi(String),
}

pub use JSubmitError as JBatchError;
