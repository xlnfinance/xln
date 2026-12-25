use ethabi::Token;
use ethabi::ethereum_types::U256;
use sha3::{Digest, Keccak256};
use xln_rscore_entity_kernel::j_batch::{
    FinalDisputeProof, JBatch, REGISTER_HASH_LADDER_REVEAL_SIGNATURE, decode_final_dispute_token,
    decode_j_batch, final_dispute_param,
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
const EIP_7825_GAS_CAP: u64 = 1 << 24;
/// TIP-1010: Tempo mainnet and Moderato.
const TEMPO_GAS_CAP: u64 = 30_000_000;
/// Matches XLNC_GAS_LIMIT in core/jurisdiction/adapter/chain-ids.ts.
const XLNC_GAS_CAP: u64 = 10_000_000;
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

/// TS `transactionGasCap`: the same table and rule.
/// Invariant: the table holds only caps that are confirmed. A listed chain is
/// held to its published rule or to the latest block, whichever is smaller. An
/// unlisted chain is held to the gas limit of its latest block and to nothing
/// lower: no rule is assumed for a chain that has not published one.
/// Counterexample: Polygon has a 30M block and no per-transaction rule; holding
/// it to EIP-7825 refused a 20M dispute response the chain would execute.
pub(super) fn transaction_gas_cap(
    chain_id: u64,
    block_gas_limit: U256,
) -> Result<U256, JSubmitError> {
    if block_gas_limit.is_zero() {
        return Err(JSubmitError::Transaction("block-gas-limit"));
    }
    let published = match chain_id {
        // Ethereum and Sepolia, Base and Base Sepolia, BNB Smart Chain.
        1 | 11_155_111 | 8_453 | 84_532 | 56 => EIP_7825_GAS_CAP,
        4_217 | 42_431 => TEMPO_GAS_CAP,
        391_337 => XLNC_GAS_CAP,
        _ => return Ok(block_gas_limit),
    };
    Ok(block_gas_limit.min(published.into()))
}

/// TS `processBatchGasFloor`: every finalization that runs a transformer
/// counts, and two of them cannot share one transaction.
pub(super) fn process_batch_gas_floor(batch: &JBatch, padded: U256) -> Result<U256, JSubmitError> {
    let transformer_finalizations = batch
        .dispute_finalizations
        .iter()
        .filter(|row| !row.final_proofbody.transformers.is_empty())
        .count();
    match transformer_finalizations {
        0 => Ok(padded),
        1 => Ok(padded.max(CLAUSE_FINALIZATION_GAS.into())),
        _ => Err(JSubmitError::Transaction(
            "transformer-finalization-batch-limit",
        )),
    }
}

/// TS `HASH_LADDER_REVEAL_GAS_FLOOR`: a node may estimate against a pending reveal that no block will hold.
const HASH_LADDER_REVEAL_GAS_FLOOR: u32 = 80_000;

/// TS `gasLimitWithinCap` with the floor of `processBatchGasFloor`.
/// Invariant: estimate <= gas limit <= cap. Headroom and the clause floor are
/// margins above the estimate, so clamping them to the cap is safe. An
/// estimate over the cap is refused, never cut: the transaction would run out
/// of gas after it was paid for. Native TRON spends energy and passes no cap.
pub(super) fn call_gas_limit(
    calldata: &[u8],
    estimated: U256,
    headroom_bps: u32,
    cap: Option<U256>,
) -> Result<U256, JSubmitError> {
    if headroom_bps < 10_000 {
        return Err(JSubmitError::Transaction("gas-headroom-bps"));
    }
    if calldata.starts_with(&dispute_call_selectors()[1]) {
        let call = decode_watchtower_counter_dispute_calldata(calldata)?;
        if !call.proof.final_proofbody.transformers.is_empty() {
            // Mirror TS `counterDisputeGasLimit`: transformer counter-disputes never
            // depend on `eth_estimateGas`; cap the protocol dispute ceiling to the
            // connected chain's per-tx cap.
            return Ok(cap.map_or(EIP_7825_GAS_CAP.into(), |cap| {
                cap.min(EIP_7825_GAS_CAP.into())
            }));
        }
    }
    if let Some(cap) = cap {
        if estimated.is_zero() {
            return Err(JSubmitError::Transaction("gas-estimate"));
        }
        if estimated > cap {
            return Err(JSubmitError::Transaction("gas-estimate-over-cap"));
        }
    }
    let padded = estimated
        .checked_mul(headroom_bps.into())
        .and_then(|v| v.checked_add(U256::from(9_999_u32)))
        .map(|v| v / U256::from(10_000_u32))
        .ok_or(JSubmitError::Transaction("gas-overflow"))?;
    let wanted = if calldata.starts_with(&dispute_call_selectors()[0]) {
        let batch = decode_process_batch_calldata(calldata)?.3;
        process_batch_gas_floor(&batch, padded)?
    } else if calldata.starts_with(&selector(REGISTER_HASH_LADDER_REVEAL_SIGNATURE)) {
        padded.max(HASH_LADDER_REVEAL_GAS_FLOOR.into())
    } else {
        padded
    };
    Ok(cap.map_or(wanted, |cap| wanted.min(cap)))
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
