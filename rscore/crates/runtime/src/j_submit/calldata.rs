use ethabi::Token;
use ethabi::ethereum_types::U256;
use sha3::{Digest, Keccak256};
use xln_rscore_entity_kernel::j_batch::{
    FinalDisputeProof, JBatch, decode_final_dispute_token, decode_j_batch, final_dispute_param,
};

use super::JSubmitError;
use super::submission::process_batch_calldata;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchtowerCounterDisputeCall {
    pub entity_id: [u8; 32],
    pub proof: FinalDisputeProof,
    pub last_resort_window_seconds: U256,
    pub appointment_sequence: U256,
    pub owner_authorization_hanko: Vec<u8>,
}

const WATCHTOWER_COUNTER_DISPUTE_SIGNATURE: &[u8] = b"watchtowerCounterDispute(bytes32,(bytes32,uint256,uint256,bool,bytes32,(bytes32,uint32,uint32,(int256,uint256)[],uint256[],(address,bytes,(uint256,uint256,uint256)[])[]),bytes,bytes,bytes,bool,bool),uint256,uint256,bytes)";

/// EIP-7825: Ethereum rejects a transaction that asks for more gas than this.
/// Applied to every chain here; TS `transactionGasCap` reads a per-chain table.
const TRANSACTION_GAS_LIMIT: u32 = 16_777_216;
/// What Account admission lets one signed clause body cost at finalization.
const CLAUSE_FINALIZATION_GAS: u32 = 5_000_000;

fn selector(signature: &[u8]) -> [u8; 4] {
    let mut selector = [0; 4];
    selector.copy_from_slice(&Keccak256::digest(signature)[..4]);
    selector
}

fn process_batch_params() -> Vec<ethabi::ParamType> {
    vec![
        ethabi::ParamType::FixedBytes(32),
        ethabi::ParamType::Bytes,
        ethabi::ParamType::Bytes,
        ethabi::ParamType::Uint(256),
    ]
}

fn watchtower_params() -> Vec<ethabi::ParamType> {
    vec![
        ethabi::ParamType::FixedBytes(32),
        final_dispute_param(),
        ethabi::ParamType::Uint(256),
        ethabi::ParamType::Uint(256),
        ethabi::ParamType::Bytes,
    ]
}

/// Selectors of the two Depository calls that carry a signed dispute ProofBody:
/// `processBatch` and `watchtowerCounterDispute`.
pub(crate) fn dispute_call_selectors() -> [[u8; 4]; 2] {
    [
        selector(b"processBatch(bytes32,bytes,bytes,uint256)"),
        selector(WATCHTOWER_COUNTER_DISPUTE_SIGNATURE),
    ]
}

pub fn decode_process_batch_calldata(
    calldata: &[u8],
) -> Result<(Vec<u8>, Vec<u8>, U256, JBatch), JSubmitError> {
    if calldata.len() < 4 || calldata[..4] != dispute_call_selectors()[0] {
        return Err(JSubmitError::Transaction("process-batch-selector"));
    }
    let values = ethabi::decode(&process_batch_params(), &calldata[4..])
        .map_err(|error| JSubmitError::Rpc(error.to_string()))?;
    let (
        Token::FixedBytes(entity_bytes),
        Token::Bytes(encoded),
        Token::Bytes(hanko),
        Token::Uint(nonce),
    ) = (&values[0], &values[1], &values[2], &values[3])
    else {
        return Err(JSubmitError::Transaction("process-batch-arity"));
    };
    let entity_id: [u8; 32] = entity_bytes
        .as_slice()
        .try_into()
        .map_err(|_| JSubmitError::Transaction("process-batch-entity"))?;
    if process_batch_calldata(&entity_id, encoded, hanko, *nonce) != calldata {
        return Err(JSubmitError::Transaction("process-batch-non-canonical"));
    }
    let batch = decode_j_batch(encoded)?;
    Ok((encoded.clone(), hanko.clone(), *nonce, batch))
}

/// The estimate plus headroom; a `processBatch` then follows TS
/// `resolveProcessBatchGasLimit`, except for the dispute cap: this clamps to
/// the flat EIP-7825 limit, so it differs from TS on XLNC (6,000,000 there)
/// and Tempo (30,000,000 there).
pub(super) fn call_gas_limit(
    calldata: &[u8],
    estimated: U256,
    headroom_bps: u32,
    tron: bool,
) -> Result<U256, JSubmitError> {
    let limit = estimated
        .checked_mul(headroom_bps.into())
        .and_then(|v| v.checked_add(U256::from(9_999_u32)))
        .map(|v| v / U256::from(10_000_u32))
        .ok_or(JSubmitError::Transaction("gas-overflow"))?;
    if !calldata.starts_with(&dispute_call_selectors()[0]) {
        return Ok(limit);
    }
    // The encoder admits one finalization per batch, as TS does.
    let batch = decode_process_batch_calldata(calldata)?.3;
    let finalization = batch.dispute_finalizations.first();
    let required = match finalization {
        Some(row) if !row.final_proofbody.transformers.is_empty() => {
            limit.max(CLAUSE_FINALIZATION_GAS.into())
        }
        _ => limit,
    };
    let disputes = finalization.is_some()
        || !batch.dispute_starts.is_empty()
        || !batch.counter_disputes.is_empty();
    Ok(if !tron && disputes {
        required.min(TRANSACTION_GAS_LIMIT.into())
    } else {
        required
    })
}

pub fn decode_watchtower_counter_dispute_calldata(
    calldata: &[u8],
) -> Result<WatchtowerCounterDisputeCall, JSubmitError> {
    if calldata.len() < 4 || calldata[..4] != dispute_call_selectors()[1] {
        return Err(JSubmitError::Transaction("watchtower-selector"));
    }
    let values = ethabi::decode(&watchtower_params(), &calldata[4..])
        .map_err(|error| JSubmitError::Rpc(error.to_string()))?;
    if ethabi::encode(&values) != calldata[4..] {
        return Err(JSubmitError::Transaction("watchtower-non-canonical"));
    }
    let Token::FixedBytes(entity_id) = &values[0] else {
        return Err(JSubmitError::Transaction("watchtower-entity"));
    };
    let Token::Uint(last_resort_window_seconds) = &values[2] else {
        return Err(JSubmitError::Transaction("watchtower-window"));
    };
    let Token::Uint(appointment_sequence) = &values[3] else {
        return Err(JSubmitError::Transaction("watchtower-sequence"));
    };
    let Token::Bytes(owner_authorization_hanko) = &values[4] else {
        return Err(JSubmitError::Transaction("watchtower-hanko"));
    };
    Ok(WatchtowerCounterDisputeCall {
        entity_id: entity_id
            .clone()
            .try_into()
            .map_err(|_| JSubmitError::Transaction("watchtower-entity"))?,
        proof: decode_final_dispute_token(values[1].clone())?,
        last_resort_window_seconds: *last_resort_window_seconds,
        appointment_sequence: *appointment_sequence,
        owner_authorization_hanko: owner_authorization_hanko.clone(),
    })
}
