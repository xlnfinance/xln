use std::collections::BTreeSet;

use ethabi::ethereum_types::U256;
use num_bigint::BigInt;
use serde_json::{Value, json};
use sha3::{Digest, Keccak256};
use xln_rscore_crypto::address_of_private_key;
use xln_rscore_entity_kernel::j_batch::{
    HashLadderRegistration, JBatchFeeOverrides, register_hash_ladder_reveal_calldata,
};
use xln_rscore_entity_kernel::{
    BoardProposalAuthority, EntityRegistryActionIntent, EntityRegistryActionPayload,
    hash_entity_registry_action,
};
use xln_rscore_hanko::{
    claims::BoardAuthorityValidator, compact_hanko_for_chain, verify_canonical_hanko,
};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use crate::j_watcher::JsonRpc;

use super::calldata::{call_gas_limit, transaction_gas_cap};
use super::transaction::Eip1559Transaction;
use super::{Address, JSubmitError, SealedJBatch, Word, encode_j_batch};

const DOMAIN_TEXT: &[u8] = b"XLN_DEPOSITORY_HANKO_V1";
const PROCESS_BATCH_SIGNATURE: &[u8] = b"processBatch(bytes32,bytes,bytes,uint256)";

#[cfg(test)]
#[test]
fn q64_prepared_ceiling_covers_override_raised_wire() {
    struct Market;
    impl JsonRpc for Market {
        fn call(&self, method: &str, _: Value) -> Result<Value, crate::j_watcher::JWatcherError> {
            Ok(match method {
                "eth_getBlockByNumber" => json!({"baseFeePerGas":"0x64"}),
                "eth_maxPriorityFeePerGas" => json!("0xa"),
                _ => panic!("unexpected RPC {method}"),
            })
        }
    }
    let key = [0x21; 32];
    let submitter = JSubmitter::new(
        &Market,
        JSubmitConfig {
            chain_id: 31337,
            depository_address: [0x22; 20],
            operator_private_key: key,
            max_fee_per_gas: 200.into(),
            gas_headroom_bps: 12000,
        },
    )
    .unwrap();
    for overrides in [
        JBatchFeeOverrides {
            gas_bump_bps: Some(1250),
            ..Default::default()
        },
        JBatchFeeOverrides {
            max_fee_per_gas_wei: Some("240".into()),
            ..Default::default()
        },
    ] {
        let (priority, max) = submitter.fees(Some(&overrides)).unwrap();
        assert_eq!(
            max,
            U256::from(if overrides.gas_bump_bps.is_some() {
                225
            } else {
                240
            })
        );
        let raw = hex(&Eip1559Transaction {
            chain_id: 31337,
            nonce: 7,
            to: [0x22; 20],
            value: 0.into(),
            data: vec![1],
            gas_limit: 50000.into(),
            max_fee_per_gas: max,
            max_priority_fee_per_gas: priority,
        }
        .sign(&key)
        .unwrap()
        .raw);
        let record = submitter
            .prepared_record("SimNet", "q64-attempt", raw.clone(), None)
            .unwrap();
        let limits = record
            .fee_authorization
            .unwrap()
            .validate("SimNet", "q64-attempt", &raw)
            .unwrap();
        assert_eq!(limits.max_fee_per_gas, max);
        assert_eq!(limits.max_priority_fee_per_gas, max);
    }
}

#[cfg(test)]
#[test]
fn a_new_batch_takes_the_nonce_of_an_underpriced_one_only_while_the_node_holds_it() {
    struct Node {
        known: Value,
    }
    impl JsonRpc for Node {
        fn call(&self, method: &str, _: Value) -> Result<Value, crate::j_watcher::JWatcherError> {
            Ok(match method {
                "eth_getBalance" => json!("0xde0b6b3a7640000"),
                "eth_estimateGas" => json!("0xc350"),
                "eth_getBlockByNumber" => json!({"baseFeePerGas":"0x2f","gasLimit":"0x1c9c380"}),
                "eth_call" => json!("0x"),
                "eth_maxPriorityFeePerGas" => json!("0xb"),
                "eth_getTransactionCount" => json!("0x8"),
                "eth_getTransactionByHash" => self.known.clone(),
                _ => panic!("unexpected RPC {method}"),
            })
        }
    }
    let key = [0x21; 32];
    let signed = |signer: &Word, nonce| {
        hex(&Eip1559Transaction {
            chain_id: 31337,
            nonce,
            to: [0x22; 20],
            value: 0.into(),
            data: vec![1],
            gas_limit: 50000.into(),
            max_fee_per_gas: 100.into(),
            max_priority_fee_per_gas: 10.into(),
        }
        .sign(signer)
        .unwrap()
        .raw)
    };
    let wires = [signed(&[0x23; 32], 3), signed(&key, 7)];
    let nonce_and_fees = |known: Value, cap: u64| {
        let node = Node { known };
        let config = JSubmitConfig {
            chain_id: 31337,
            depository_address: [0x22; 20],
            operator_private_key: key,
            max_fee_per_gas: cap.into(),
            gas_headroom_bps: 12000,
        };
        let submitter = JSubmitter::new(&node, config).unwrap();
        let payer_nonce = submitter
            .find_stuck_wire(&wires, 1250, None)
            .unwrap()
            .unwrap_or(PayerNonce::From(0));
        let raw = submitter
            .prepare_calldata([0x22; 20], vec![2], &key, None, payer_nonce)
            .unwrap();
        let wire = super::prepared_wire::decode_prepared_transaction(&raw, false).unwrap();
        (
            wire.nonce,
            wire.max_fee.low_u64(),
            wire.priority_fee.low_u64(),
        )
    };
    assert_eq!(
        nonce_and_fees(json!({"blockNumber":null}), 200),
        (7, 113, 12)
    );
    // Dropped by the node, mined, or not to be outbid under the payer's cap.
    assert_eq!(nonce_and_fees(Value::Null, 200), (8, 105, 11));
    assert_eq!(
        nonce_and_fees(json!({"blockNumber":"0x5"}), 200),
        (8, 105, 11)
    );
    assert_eq!(
        nonce_and_fees(json!({"blockNumber":null}), 110),
        (8, 105, 11)
    );
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JSubmitConfig {
    pub chain_id: u64,
    pub depository_address: Address,
    pub operator_private_key: Word,
    pub max_fee_per_gas: U256,
    pub gas_headroom_bps: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessedBatchEvidence {
    pub entity_id: Word,
    pub batch_hash: Word,
    pub entity_nonce: U256,
    pub transaction_hash: Word,
    pub block_number: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JSubmitOutcome {
    Authenticated(ProcessedBatchEvidence),
    Broadcast {
        transaction_hash: Word,
        transaction_nonce: u64,
    },
    MinedAwaitingAuthentication {
        transaction_hash: Word,
        block_number: u64,
    },
    AwaitingAuthenticatedEvidence,
}

/// Which payer nonce a new transaction takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayerNonce {
    /// The first one that is free at the node, and at least this one.
    From(u64),
    /// The nonce of a pending wire, with the lowest fees that replace it.
    Replace {
        nonce: u64,
        max_fee: U256,
        priority_fee: U256,
    },
}

pub enum JSubmitPreparation {
    Prepared(String),
    Resolved(JSubmitOutcome),
}

pub struct ControlBoardProposal<'a> {
    pub entity_registry: Address,
    pub shareholder_entity_id: &'a Word,
    pub target_entity_id: &'a Word,
    pub authority: BoardProposalAuthority,
    pub encoded_board: &'a [u8],
    pub target_board_epoch: u64,
    pub action_nonce: U256,
    pub proposal_hash: &'a Word,
    pub supporter_hankos: &'a [(&'a Word, &'a [u8])],
    pub signer_key: &'a Word,
    pub board_authority: Option<BoardAuthorityValidator<'a>>,
}

pub struct JSubmitter<'a> {
    rpc: &'a dyn JsonRpc,
    config: JSubmitConfig,
}

fn rpc_error(error: impl ToString) -> JSubmitError {
    JSubmitError::Rpc(error.to_string())
}
fn quantity(value: &Value, field: &'static str) -> Result<U256, JSubmitError> {
    let text = value.as_str().ok_or(JSubmitError::Transaction(field))?;
    let raw = text
        .strip_prefix("0x")
        .ok_or(JSubmitError::Transaction(field))?;
    if raw.is_empty() {
        return Err(JSubmitError::Transaction(field));
    }
    U256::from_str_radix(raw, 16).map_err(|_| JSubmitError::Transaction(field))
}

fn u64_quantity(value: &Value, field: &'static str) -> Result<u64, JSubmitError> {
    let value = quantity(value, field)?;
    if value > U256::from(u64::MAX) {
        return Err(JSubmitError::Transaction(field));
    }
    Ok(value.low_u64())
}

fn word(value: &Value, field: &'static str) -> Result<Word, JSubmitError> {
    let text = value.as_str().ok_or(JSubmitError::Transaction(field))?;
    let decoded = hex::decode(
        text.strip_prefix("0x")
            .ok_or(JSubmitError::Transaction(field))?,
    )
    .map_err(|_| JSubmitError::Transaction(field))?;
    decoded
        .try_into()
        .map_err(|_| JSubmitError::Transaction(field))
}

pub(super) fn classify_finalization_chain_time(
    finalization: &super::FinalDisputeProof,
    account: &[ethabi::Token],
    chain_timestamp: u64,
) -> Result<(), JSubmitError> {
    let Some(not_before) = finalization.submit_not_before_timestamp else {
        return Ok(());
    };
    if not_before == 0 || account.len() != 15 {
        return Err(JSubmitError::Transaction(
            "finalization-chain-account-shape",
        ));
    }
    if account[1] == ethabi::Token::FixedBytes(vec![0; 32]) {
        return Ok(());
    }
    if account[0] != ethabi::Token::Uint(finalization.initial_nonce)
        || account[2] != ethabi::Token::Uint(not_before.into())
        || account[6] != ethabi::Token::FixedBytes(finalization.initial_proofbody_hash.to_vec())
        || account[14] != ethabi::Token::Bool(finalization.started_by_left)
    {
        return Err(JSubmitError::Transaction(
            "finalization-chain-identity-mismatch",
        ));
    }
    if chain_timestamp < not_before {
        return Err(JSubmitError::Rpc(format!(
            "DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME:head={chain_timestamp}:notBefore={not_before}"
        )));
    }
    Ok(())
}

pub fn depository_batch_hash(
    chain_id: u64,
    address: &Address,
    entity_id: &Word,
    encoded: &[u8],
    nonce: U256,
) -> Word {
    let domain: Word = Keccak256::digest(DOMAIN_TEXT).into();
    let mut nonce_word = [0_u8; 32];
    nonce.to_big_endian(&mut nonce_word);
    let mut chain_word = [0_u8; 32];
    U256::from(chain_id).to_big_endian(&mut chain_word);
    let mut hasher = Keccak256::new();
    hasher.update(domain);
    hasher.update(chain_word);
    hasher.update(address);
    hasher.update(entity_id);
    hasher.update(encoded);
    hasher.update(nonce_word);
    hasher.finalize().into()
}

pub fn process_batch_calldata(
    entity_id: &Word,
    encoded: &[u8],
    hanko: &[u8],
    nonce: U256,
) -> Vec<u8> {
    let mut calldata = Vec::new();
    calldata.extend_from_slice(&Keccak256::digest(PROCESS_BATCH_SIGNATURE)[..4]);
    calldata.extend_from_slice(&ethabi::encode(&[
        ethabi::Token::FixedBytes(entity_id.to_vec()),
        ethabi::Token::Bytes(encoded.to_vec()),
        ethabi::Token::Bytes(hanko.to_vec()),
        ethabi::Token::Uint(nonce),
    ]));
    calldata
}

impl<'a> JSubmitter<'a> {
    pub fn new(rpc: &'a dyn JsonRpc, config: JSubmitConfig) -> Result<Self, JSubmitError> {
        if config.chain_id == 0
            || config.gas_headroom_bps < 10_000
            || config.max_fee_per_gas.is_zero()
        {
            return Err(JSubmitError::Transaction("config"));
        }
        address_of_private_key(&config.operator_private_key)
            .ok_or(JSubmitError::Transaction("operator-key"))?;
        Ok(Self { rpc, config })
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, JSubmitError> {
        self.rpc.call(method, params).map_err(rpc_error)
    }

    fn entity_nonce(&self, entity_id: &Word) -> Result<U256, JSubmitError> {
        let selector = Keccak256::digest(b"entityNonces(bytes32)");
        let mut data = Vec::with_capacity(36);
        data.extend_from_slice(&selector[..4]);
        data.extend_from_slice(entity_id);
        quantity(
            &self.call(
                "eth_call",
                json!([{
            "to": hex(&self.config.depository_address), "data": hex(&data)
        }, "latest"]),
            )?,
            "entity-nonce",
        )
    }

    fn transaction_nonce(&self, operator: &Address) -> Result<u64, JSubmitError> {
        let address = hex(operator);
        let latest = u64_quantity(
            &self.call("eth_getTransactionCount", json!([address, "latest"]))?,
            "tx-nonce",
        )?;
        let pending = u64_quantity(
            &self.call("eth_getTransactionCount", json!([hex(operator), "pending"]))?,
            "tx-nonce",
        )?;
        Ok(latest.max(pending))
    }

    fn fees(&self, overrides: Option<&JBatchFeeOverrides>) -> Result<(U256, U256), JSubmitError> {
        let block = self.call("eth_getBlockByNumber", json!(["latest", false]))?;
        let base = quantity(
            block
                .get("baseFeePerGas")
                .ok_or(JSubmitError::Transaction("base-fee"))?,
            "base-fee",
        )?;
        let mut priority = quantity(
            &self.call("eth_maxPriorityFeePerGas", json!([]))?,
            "priority-fee",
        )?
        .min(self.config.max_fee_per_gas);
        let mut max = base
            .checked_mul(U256::from(2_u8))
            .and_then(|v| v.checked_add(priority))
            .ok_or(JSubmitError::Transaction("fee-overflow"))?
            .min(self.config.max_fee_per_gas);
        if let Some(overrides) = overrides {
            if let Some(value) = overrides.max_fee_per_gas_wei.as_deref() {
                max = U256::from_dec_str(value)
                    .map_err(|_| JSubmitError::Transaction("max-fee-override"))?;
            }
            if let Some(value) = overrides.max_priority_fee_per_gas_wei.as_deref() {
                priority = U256::from_dec_str(value)
                    .map_err(|_| JSubmitError::Transaction("priority-fee-override"))?;
            }
            if let Some(bump) = overrides.gas_bump_bps.filter(|value| *value > 0) {
                let factor = U256::from(
                    10_000_u64
                        .checked_add(bump)
                        .ok_or(JSubmitError::Transaction("fee-bump-overflow"))?,
                );
                let rounded = U256::from(9_999_u32);
                max = max
                    .checked_mul(factor)
                    .and_then(|value| value.checked_add(rounded))
                    .map(|value| value / U256::from(10_000_u32))
                    .ok_or(JSubmitError::Transaction("max-fee-bump-overflow"))?;
                priority = priority
                    .checked_mul(factor)
                    .and_then(|value| value.checked_add(rounded))
                    .map(|value| value / U256::from(10_000_u32))
                    .ok_or(JSubmitError::Transaction("priority-fee-bump-overflow"))?;
            }
        }
        if priority > max {
            return Err(JSubmitError::Transaction("priority-above-max"));
        }
        Ok((priority, max))
    }

    pub(super) fn gas_limit_to(
        &self,
        operator: &Address,
        to: &Address,
        calldata: &[u8],
    ) -> Result<U256, JSubmitError> {
        let mut request = json!({
            "from": hex(operator), "to": hex(to), "data": hex(calldata), "value": "0x0"
        });
        let estimated = quantity(
            &self.call("eth_estimateGas", json!([request]))?,
            "gas-limit",
        )?;
        let block = self.call("eth_getBlockByNumber", json!(["latest", false]))?;
        let block_gas_limit = quantity(
            block
                .get("gasLimit")
                .ok_or(JSubmitError::Transaction("block-gas-limit"))?,
            "block-gas-limit",
        )?;
        let cap = transaction_gas_cap(self.config.chain_id, block_gas_limit)?;
        let limit = call_gas_limit(calldata, estimated, self.config.gas_headroom_bps, Some(cap))?;
        // The node checks the call with the exact limit the transaction asks for.
        request["gas"] = json!(format!("{limit:#x}"));
        self.call("eth_call", json!([request, "latest"]))?;
        Ok(limit)
    }

    fn prepare_calldata(
        &self,
        to: Address,
        calldata: Vec<u8>,
        signer_key: &Word,
        fee_overrides: Option<&JBatchFeeOverrides>,
        payer_nonce: PayerNonce,
    ) -> Result<String, JSubmitError> {
        if self.rpc.tron_rpc_attested() {
            if fee_overrides.is_some() {
                return Err(JSubmitError::Transaction("tron-ethereum-fee-overrides"));
            }
            return super::tron::prepare(
                self.rpc,
                &to,
                &calldata,
                signer_key,
                self.config.gas_headroom_bps,
            );
        }
        let operator =
            address_of_private_key(signer_key).ok_or(JSubmitError::Transaction("operator-key"))?;
        if quantity(
            &self.call("eth_getBalance", json!([hex(&operator), "latest"]))?,
            "operator-balance",
        )?
        .is_zero()
        {
            return Err(JSubmitError::Transaction("operator-unfunded"));
        }
        let gas_limit = self.gas_limit_to(&operator, &to, &calldata)?;
        let (mut max_priority_fee_per_gas, mut max_fee_per_gas) = self.fees(fee_overrides)?;
        let nonce = match payer_nonce {
            PayerNonce::From(first) => self.transaction_nonce(&operator)?.max(first),
            PayerNonce::Replace {
                nonce,
                max_fee,
                priority_fee,
            } => {
                max_fee_per_gas = max_fee_per_gas.max(max_fee);
                max_priority_fee_per_gas = max_priority_fee_per_gas.max(priority_fee);
                nonce
            }
        };
        let transaction = Eip1559Transaction {
            chain_id: self.config.chain_id,
            nonce,
            max_priority_fee_per_gas,
            max_fee_per_gas,
            gas_limit,
            to,
            value: U256::zero(),
            data: calldata,
        }
        .sign(signer_key)?;
        Ok(hex(&transaction.raw))
    }

    fn submit_calldata(
        &self,
        to: Address,
        calldata: Vec<u8>,
        signer_key: &Word,
        fee_overrides: Option<&JBatchFeeOverrides>,
        authenticated: &[ProcessedBatchEvidence],
    ) -> Result<JSubmitOutcome, JSubmitError> {
        let raw =
            self.prepare_calldata(to, calldata, signer_key, fee_overrides, PayerNonce::From(0))?;
        self.broadcast_prepared(&raw, authenticated)
    }

    pub(crate) fn prepared_record(
        &self,
        jurisdiction: &str,
        id: &str,
        raw: String,
        approved: Option<U256>,
    ) -> Result<super::JPreparedTransactionData, JSubmitError> {
        let fee_authorization = if self.rpc.tron_rpc_attested() {
            None
        } else {
            let wire = super::prepared_wire::decode_prepared_transaction(&raw, false)?;
            Some(super::EvmFeeAuthorization::sign(
                jurisdiction,
                id,
                &raw,
                approved
                    .unwrap_or(self.config.max_fee_per_gas)
                    .max(wire.max_fee),
                &self.config.operator_private_key,
            )?)
        };
        Ok(super::JPreparedTransactionData {
            jurisdiction_name: jurisdiction.into(),
            attempt_id: id.into(),
            raw_transaction: raw,
            fee_authorization,
        })
    }

    /// The oldest pending wire of this payer that competes for the same Entity nonce, with the fees
    /// that replace it. TS `findStuckWire`.
    ///
    /// Counterexample: an underpriced batch waits at payer nonce 7 and a dispute answer is signed at
    /// 8. The chain takes 8 only after 7, so the answer misses its deadline. The contract runs one
    /// batch per Entity nonce, so the answer loses nothing when it takes nonce 7. A wire that the
    /// node no longer has leaves its nonce free for ordinary allocation.
    pub(crate) fn find_stuck_wire(
        &self,
        wires: &[String],
        minimum_bump_bps: u64,
        approved: Option<U256>,
    ) -> Result<Option<PayerNonce>, JSubmitError> {
        let payer = address_of_private_key(&self.config.operator_private_key);
        let mut stuck: Option<super::prepared_wire::PreparedTransaction> = None;
        for raw in wires {
            let wire = super::prepared_wire::decode_prepared_transaction(raw, false)?;
            if payer != Some(wire.signer) {
                continue;
            }
            let known = self.call("eth_getTransactionByHash", json!([hex(&wire.hash)]))?;
            if known.is_null() || !known["blockNumber"].is_null() {
                continue;
            }
            if stuck.as_ref().is_none_or(|old| {
                wire.nonce < old.nonce || (wire.nonce == old.nonce && wire.max_fee > old.max_fee)
            }) {
                stuck = Some(wire);
            }
        }
        let Some(stuck) = stuck else {
            return Ok(None);
        };
        let priority_fee = super::evm_fee::bump(stuck.priority_fee, minimum_bump_bps)?;
        let max_fee = super::evm_fee::bump(stuck.max_fee, minimum_bump_bps)?.max(priority_fee);
        // Above the payer's cap nothing may replace it, so the batch waits behind it as any other
        // transaction does.
        Ok(
            (max_fee <= approved.unwrap_or(self.config.max_fee_per_gas)).then_some(
                PayerNonce::Replace {
                    nonce: stuck.nonce,
                    max_fee,
                    priority_fee,
                },
            ),
        )
    }

    pub(crate) fn prepare_evm_replacement(
        &self,
        raw: &str,
        minimum_bump_bps: u64,
        force: bool,
        limits: &super::EvmFeeLimits,
    ) -> Result<Option<String>, JSubmitError> {
        if self.rpc.tron_rpc_attested() {
            return Ok(None);
        }
        let old = super::prepared_wire::decode_prepared_transaction(raw, false)?;
        if address_of_private_key(&self.config.operator_private_key) != Some(old.signer) {
            return Err(JSubmitError::Transaction("replacement-payer"));
        }
        let (market_tip, market_max) = self.fees(None)?;
        if !force && market_max <= old.max_fee && market_tip <= old.priority_fee {
            return Ok(None);
        }
        let priority = super::evm_fee::bump(old.priority_fee, minimum_bump_bps)?.max(market_tip);
        let tx = Eip1559Transaction {
            chain_id: old
                .chain_id
                .ok_or(JSubmitError::Transaction("replacement-chain"))?,
            nonce: old.nonce,
            to: old.to,
            value: old.value,
            data: old.data,
            gas_limit: old.gas_limit,
            max_priority_fee_per_gas: priority,
            max_fee_per_gas: super::evm_fee::bump(old.max_fee, minimum_bump_bps)?
                .max(market_max)
                .max(priority),
        };
        if !limits.allows(tx.max_fee_per_gas, tx.max_priority_fee_per_gas) {
            return Ok(None);
        }
        let raw_next = hex(&tx.sign(&self.config.operator_private_key)?.raw);
        super::evm_fee::validate(raw, &raw_next, &hex(&old.hash), minimum_bump_bps)?;
        Ok(Some(raw_next))
    }

    pub(crate) fn prepare_native_replacement(
        &self,
        raw: &str,
    ) -> Result<Option<(String, Value)>, JSubmitError> {
        let Some(evidence) = super::native_expiry::read_expiry_evidence(self.rpc, raw)? else {
            return Ok(None);
        };
        let old = super::prepared_wire::decode_prepared_transaction(raw, true)?;
        if address_of_private_key(&self.config.operator_private_key) != Some(old.signer) {
            return Err(JSubmitError::Transaction("replacement-payer"));
        }
        let replacement = self.prepare_calldata(
            old.to,
            old.data,
            &self.config.operator_private_key,
            None,
            PayerNonce::From(0),
        )?;
        let hash = format!("0x{}", hex::encode(old.hash));
        super::native_replacement::validate_native_replacement(raw, &replacement, &hash, &evidence)
            .map_err(JSubmitError::Rpc)?;
        Ok(Some((replacement, evidence)))
    }

    pub fn broadcast_prepared(
        &self,
        raw: &str,
        authenticated: &[ProcessedBatchEvidence],
    ) -> Result<JSubmitOutcome, JSubmitError> {
        let native = self.rpc.tron_rpc_attested();
        let wire = super::prepared_wire::decode_prepared_transaction(raw, native)?;
        let receipt =
            self.receipt_status(&wire.hash, authenticated)
                .map_err(|error| match error {
                    JSubmitError::Transaction("receipt-reverted") => JSubmitError::Rpc(
                        "J_PREPARED_RECEIPT_REVERTED_AWAITING_AUTHENTICATED_EVIDENCE".into(),
                    ),
                    error => error,
                })?;
        if let Some(receipt) = receipt {
            return Ok(receipt);
        }
        if native {
            let head = self
                .rpc
                .tron_call("getnowblock", json!({}))
                .map_err(rpc_error)?;
            let now = head
                .pointer("/block_header/raw_data/timestamp")
                .and_then(Value::as_u64)
                .ok_or(JSubmitError::Transaction("tron-head-time"))?;
            if wire.expires_at.is_some_and(|expiry| expiry <= now) {
                return Err(JSubmitError::Rpc(
                    "TRON_PREPARED_TRANSACTION_EXPIRED_UNRESOLVED".into(),
                ));
            }
            let result = self
                .rpc
                .tron_call("broadcasthex", json!({"transaction": &raw[2..]}))
                .map_err(rpc_error)?;
            let duplicate =
                result.get("code").and_then(Value::as_str) == Some("DUP_TRANSACTION_ERROR");
            if result.get("result").and_then(Value::as_bool) != Some(true) && !duplicate {
                return Err(JSubmitError::Rpc(format!("tron-broadcast:{result}")));
            }
            if !duplicate
                && result
                    .get("txid")
                    .and_then(Value::as_str)
                    .and_then(|v| hex::decode(v).ok())
                    .as_deref()
                    != Some(wire.hash.as_slice())
            {
                return Err(JSubmitError::Transaction("tron-broadcast-hash"));
            }
        } else {
            match self.call("eth_sendRawTransaction", json!([raw])) {
                Ok(returned) if word(&returned, "transaction-hash")? == wire.hash => {}
                Ok(_) => return Err(JSubmitError::Transaction("transaction-hash-mismatch")),
                Err(JSubmitError::Rpc(message))
                    if ["already known", "already imported", "known transaction"]
                        .iter()
                        .any(|known| message.to_ascii_lowercase().contains(known)) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(self
            .receipt_status(&wire.hash, authenticated)
            .map_err(|error| match error {
                JSubmitError::Transaction("receipt-reverted") => JSubmitError::Rpc(
                    "J_PREPARED_RECEIPT_REVERTED_AWAITING_AUTHENTICATED_EVIDENCE".into(),
                ),
                error => error,
            })?
            .unwrap_or(JSubmitOutcome::Broadcast {
                transaction_hash: wire.hash,
                transaction_nonce: wire.nonce,
            }))
    }

    /// Exact TS `mint` maintenance operation. Depository exposes this only on
    /// the two canonical local-dev chains; production reserve funding remains
    /// a normal token/deposit flow and cannot enter through this method.
    pub fn submit_mint_reserves(
        &self,
        entity_id: &Word,
        token_id: u64,
        amount: &BigInt,
    ) -> Result<JSubmitOutcome, JSubmitError> {
        if !matches!(self.config.chain_id, 31_337 | 31_338) {
            return Err(JSubmitError::Transaction("mint-non-dev-chain"));
        }
        let (_, magnitude) = amount.to_bytes_be();
        if amount.sign() != num_bigint::Sign::Plus || magnitude.len() > 32 {
            return Err(JSubmitError::Transaction("mint-amount"));
        }
        let value = U256::from_big_endian(&magnitude);
        if value.is_zero() {
            return Err(JSubmitError::Transaction("mint-amount"));
        }
        let mut calldata = Vec::new();
        calldata
            .extend_from_slice(&Keccak256::digest(b"mintToReserve(bytes32,uint256,uint256)")[..4]);
        calldata.extend_from_slice(&ethabi::encode(&[
            ethabi::Token::FixedBytes(entity_id.to_vec()),
            ethabi::Token::Uint(U256::from(token_id)),
            ethabi::Token::Uint(value),
        ]));
        self.submit_calldata(
            self.config.depository_address,
            calldata,
            &self.config.operator_private_key,
            None,
            &[],
        )
    }

    /// Permissionless: the witness is its own authority. It takes the next nonce of the payer, and
    /// if that one belongs to a signed batch, the batch goes first. Behind a missing nonce no node
    /// counts the reveal, and the next batch would sign the same one.
    pub(crate) fn submit_target_reveal(
        &self,
        registration: &HashLadderRegistration,
        signed_nonces: &BTreeSet<u64>,
    ) -> Result<Word, JSubmitError> {
        let raw = self.prepare_calldata(
            self.config.depository_address,
            register_hash_ladder_reveal_calldata(registration),
            &self.config.operator_private_key,
            None,
            PayerNonce::From(0),
        )?;
        let native = self.rpc.tron_rpc_attested();
        let wire = super::prepared_wire::decode_prepared_transaction(&raw, native)?;
        if signed_nonces.contains(&wire.nonce) {
            return Err(JSubmitError::Rpc("REVEAL_WAITS_FOR_SIGNED_BATCH".into()));
        }
        self.broadcast_prepared(&raw, &[])?;
        Ok(wire.hash)
    }

    pub fn submit_control_board_proposal(
        &self,
        proposal: ControlBoardProposal<'_>,
    ) -> Result<JSubmitOutcome, JSubmitError> {
        let ControlBoardProposal {
            entity_registry,
            shareholder_entity_id,
            target_entity_id,
            authority,
            encoded_board,
            target_board_epoch,
            action_nonce,
            proposal_hash,
            supporter_hankos,
            signer_key,
            board_authority,
        } = proposal;
        let new_board_hash: Word = Keccak256::digest(encoded_board).into();
        // The contract counts the proposals of the board and those of the shareholders apart.
        let nonce_getter = match authority {
            BoardProposalAuthority::Board => "boardActionNonces(bytes32)",
            BoardProposalAuthority::Control => "controlActionNonces(bytes32)",
        };
        let authority = ethabi::Token::Uint(U256::from(authority as u8));
        let domain: Word = Keccak256::digest(b"XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1").into();
        let encoded = ethabi::encode(&[
            ethabi::Token::FixedBytes(domain.to_vec()),
            ethabi::Token::Uint(U256::from(self.config.chain_id)),
            ethabi::Token::Address(entity_registry.into()),
            ethabi::Token::FixedBytes(target_entity_id.to_vec()),
            ethabi::Token::Uint(U256::from(target_board_epoch)),
            ethabi::Token::FixedBytes(new_board_hash.to_vec()),
            authority.clone(),
            ethabi::Token::Uint(action_nonce),
        ]);
        let computed: Word = Keccak256::digest(&encoded).into();
        if &computed != proposal_hash || supporter_hankos.is_empty() {
            return Err(JSubmitError::Transaction("governance-proposal-hash"));
        }
        for (supporter, hanko) in supporter_hankos {
            verify_canonical_hanko(hanko, proposal_hash, Some(supporter), board_authority)
                .map_err(|reason| JSubmitError::Hanko(reason.to_string()))?;
        }
        let selector = Keccak256::digest(nonce_getter);
        let mut nonce_call = Vec::with_capacity(36);
        nonce_call.extend_from_slice(&selector[..4]);
        nonce_call.extend_from_slice(target_entity_id);
        let chain_nonce = quantity(
            &self.call(
                "eth_call",
                json!([{"to":hex(&entity_registry),"data":hex(&nonce_call)},"latest"]),
            )?,
            "governance-chain-nonce",
        )?;
        if chain_nonce >= action_nonce {
            let proposed = self.entity_registry_board_hashes(&entity_registry, target_entity_id)?;
            if chain_nonce == action_nonce
                && (proposed.0 == new_board_hash || proposed.1 == new_board_hash)
            {
                return Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence);
            }
            return Err(JSubmitError::Transaction("governance-nonce-consumed"));
        }
        if chain_nonce.checked_add(U256::one()) != Some(action_nonce) {
            return Err(JSubmitError::Transaction("governance-nonce-gap"));
        }
        let mut calldata = Vec::new();
        calldata.extend_from_slice(
            &Keccak256::digest(b"proposeBoard(bytes32,bytes,uint8,bytes[])")[..4],
        );
        calldata.extend_from_slice(&ethabi::encode(&[
            ethabi::Token::FixedBytes(target_entity_id.to_vec()),
            ethabi::Token::Bytes(encoded_board.to_vec()),
            authority,
            ethabi::Token::Array(
                supporter_hankos
                    .iter()
                    .map(|(_, hanko)| ethabi::Token::Bytes(hanko.to_vec()))
                    .collect(),
            ),
        ]));
        let _ = shareholder_entity_id;
        self.submit_calldata(entity_registry, calldata, signer_key, None, &[])
    }

    pub fn submit_activate_board(
        &self,
        entity_registry: Address,
        target_entity_id: &Word,
        signer_key: &Word,
    ) -> Result<JSubmitOutcome, JSubmitError> {
        let (proposed, _) =
            self.entity_registry_board_hashes(&entity_registry, target_entity_id)?;
        if proposed == [0; 32] {
            return Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence);
        }
        let mut calldata = Vec::new();
        calldata.extend_from_slice(&Keccak256::digest(b"activateBoard(bytes32)")[..4]);
        calldata.extend_from_slice(target_entity_id);
        self.submit_calldata(entity_registry, calldata, signer_key, None, &[])
    }

    fn entity_registry_board_hashes(
        &self,
        entity_registry: &Address,
        entity_id: &Word,
    ) -> Result<(Word, Word), JSubmitError> {
        let selector = Keccak256::digest(b"entities(bytes32)");
        let mut calldata = Vec::with_capacity(36);
        calldata.extend_from_slice(&selector[..4]);
        calldata.extend_from_slice(entity_id);
        let raw = self.call(
            "eth_call",
            json!([{"to":hex(entity_registry),"data":hex(&calldata)},"latest"]),
        )?;
        let bytes = hex::decode(
            raw.as_str()
                .and_then(|value| value.strip_prefix("0x"))
                .ok_or(JSubmitError::Transaction("governance-entity"))?,
        )
        .map_err(|_| JSubmitError::Transaction("governance-entity"))?;
        if bytes.len() < 128 {
            return Err(JSubmitError::Transaction("governance-entity"));
        }
        let mut current = [0; 32];
        current.copy_from_slice(&bytes[..32]);
        let mut proposed = [0; 32];
        proposed.copy_from_slice(&bytes[96..128]);
        Ok((proposed, current))
    }

    pub fn submit_entity_registry_action(
        &self,
        intent: &EntityRegistryActionIntent,
        hanko: &[u8],
        signer_key: &Word,
        board_authority: Option<BoardAuthorityValidator<'_>>,
    ) -> Result<JSubmitOutcome, JSubmitError> {
        if intent.chain_id != U256::from(self.config.chain_id) {
            return Err(JSubmitError::Transaction("provider-chain-id"));
        }
        let computed = hash_entity_registry_action(intent);
        if computed != intent.action_hash {
            return Err(JSubmitError::Transaction("provider-action-hash"));
        }
        let entity_id: Word = intent
            .entity_id
            .strip_prefix("0x")
            .and_then(|raw| hex::decode(raw).ok())
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or(JSubmitError::Transaction("provider-entity-id"))?;
        verify_canonical_hanko(
            hanko,
            &intent.action_hash,
            Some(&entity_id),
            board_authority,
        )
        .map_err(|reason| JSubmitError::Hanko(reason.to_string()))?;
        let selector = Keccak256::digest(b"entityActionNonces(bytes32)");
        let mut nonce_call = Vec::with_capacity(36);
        nonce_call.extend_from_slice(&selector[..4]);
        nonce_call.extend_from_slice(&entity_id);
        let onchain_nonce = quantity(
            &self.call(
                "eth_call",
                json!([{
            "to":hex(&intent.entity_registry_address), "data":hex(&nonce_call)
        }, "latest"]),
            )?,
            "provider-action-nonce",
        )?;
        if onchain_nonce >= intent.action_nonce {
            return Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence);
        }
        if onchain_nonce.checked_add(U256::one()) != Some(intent.action_nonce) {
            return Err(JSubmitError::Transaction("provider-action-nonce-gap"));
        }
        let (signature, tokens) = match &intent.payload {
            EntityRegistryActionPayload::Transfer {
                to,
                token_id,
                amount,
            } => (
                b"entityTransferTokens(uint256,address,uint256,uint256,bytes)".as_slice(),
                vec![
                    ethabi::Token::Uint(intent.entity_number),
                    ethabi::Token::Address((*to).into()),
                    ethabi::Token::Uint(*token_id),
                    ethabi::Token::Uint(*amount),
                    ethabi::Token::Bytes(hanko.to_vec()),
                ],
            ),
            EntityRegistryActionPayload::ReleaseControlShares {
                recipient,
                control_amount,
                dividend_amount,
                purpose,
            } => (
                b"releaseControlShares(uint256,address,uint256,uint256,string,bytes)".as_slice(),
                vec![
                    ethabi::Token::Uint(intent.entity_number),
                    ethabi::Token::Address((*recipient).into()),
                    ethabi::Token::Uint(*control_amount),
                    ethabi::Token::Uint(*dividend_amount),
                    ethabi::Token::String(purpose.clone()),
                    ethabi::Token::Bytes(hanko.to_vec()),
                ],
            ),
            EntityRegistryActionPayload::Cancel {
                cancelled_action_hash,
                cancelled_action_kind,
            } => (
                b"cancelEntityRegistryAction(uint256,bytes32,uint8,bytes)".as_slice(),
                vec![
                    ethabi::Token::Uint(intent.entity_number),
                    ethabi::Token::FixedBytes(cancelled_action_hash.to_vec()),
                    ethabi::Token::Uint(U256::from(*cancelled_action_kind)),
                    ethabi::Token::Bytes(hanko.to_vec()),
                ],
            ),
        };
        let mut calldata = Vec::new();
        calldata.extend_from_slice(&Keccak256::digest(signature)[..4]);
        calldata.extend_from_slice(&ethabi::encode(&tokens));
        self.submit_calldata(
            intent.entity_registry_address,
            calldata,
            signer_key,
            None,
            &[],
        )
    }

    pub fn submit(
        &self,
        sealed: &SealedJBatch,
        fee_overrides: Option<&JBatchFeeOverrides>,
        external_signer_private_key: Option<&Word>,
        board_authority: Option<BoardAuthorityValidator<'_>>,
        authenticated: &[ProcessedBatchEvidence],
    ) -> Result<JSubmitOutcome, JSubmitError> {
        match self.prepare_batch(
            sealed,
            fee_overrides,
            external_signer_private_key,
            board_authority,
            authenticated,
            PayerNonce::From(0),
        )? {
            JSubmitPreparation::Prepared(raw) => self.broadcast_prepared(&raw, authenticated),
            JSubmitPreparation::Resolved(outcome) => Ok(outcome),
        }
    }

    fn validate_finalization_chain_time(&self, sealed: &SealedJBatch) -> Result<(), JSubmitError> {
        let timed: Vec<_> = sealed
            .batch
            .dispute_finalizations
            .iter()
            .filter(|item| item.submit_not_before_timestamp.is_some())
            .collect();
        if timed.is_empty() {
            return Ok(());
        }
        if timed.len() != 1 || sealed.batch.dispute_finalizations.len() != 1 {
            return Err(JSubmitError::Transaction(
                "finalization-chain-gate-cardinality",
            ));
        }
        let finalization = timed[0];
        let mut parties = [sealed.entity_id, finalization.counterentity];
        parties.sort();
        let mut calldata = Keccak256::digest(b"_accounts(bytes)")[..4].to_vec();
        calldata.extend(ethabi::encode(&[ethabi::Token::Bytes(parties.concat())]));
        let result = self.call(
            "eth_call",
            json!([{"to":hex(&self.config.depository_address),"data":hex(&calldata)},"latest"]),
        )?;
        let bytes = result
            .as_str()
            .and_then(|value| value.strip_prefix("0x"))
            .and_then(|value| hex::decode(value).ok())
            .ok_or(JSubmitError::Transaction(
                "finalization-chain-account-encoding",
            ))?;
        use ethabi::ParamType::{Bool, FixedBytes, Uint};
        let account = ethabi::decode(
            &[
                Uint(256),
                FixedBytes(32),
                Uint(256),
                Uint(256),
                Uint(32),
                Uint(32),
                FixedBytes(32),
                Bool,
                Uint(256),
                FixedBytes(32),
                Bool,
                FixedBytes(32),
                FixedBytes(32),
                FixedBytes(32),
                Bool,
            ],
            &bytes,
        )
        .map_err(|_| JSubmitError::Transaction("finalization-chain-account-encoding"))?;
        if ethabi::encode(&account) != bytes {
            return Err(JSubmitError::Transaction(
                "finalization-chain-account-encoding",
            ));
        }
        let head = self.call("eth_getBlockByNumber", json!(["latest", false]))?;
        let timestamp = u64_quantity(&head["timestamp"], "finalization-chain-timestamp")?;
        classify_finalization_chain_time(finalization, &account, timestamp)
    }

    pub fn prepare_batch(
        &self,
        sealed: &SealedJBatch,
        fee_overrides: Option<&JBatchFeeOverrides>,
        external_signer_private_key: Option<&Word>,
        board_authority: Option<BoardAuthorityValidator<'_>>,
        authenticated: &[ProcessedBatchEvidence],
        payer_nonce: PayerNonce,
    ) -> Result<JSubmitPreparation, JSubmitError> {
        let encoded = encode_j_batch(&sealed.batch)?;
        let batch_hash = depository_batch_hash(
            self.config.chain_id,
            &self.config.depository_address,
            &sealed.entity_id,
            &encoded,
            sealed.nonce,
        );
        if let Some(evidence) = authenticated.iter().find(|event| {
            event.entity_id == sealed.entity_id
                && event.batch_hash == batch_hash
                && event.entity_nonce == sealed.nonce
        }) {
            return Ok(JSubmitPreparation::Resolved(JSubmitOutcome::Authenticated(
                evidence.clone(),
            )));
        }
        verify_canonical_hanko(
            &sealed.hanko,
            &batch_hash,
            Some(&sealed.entity_id),
            board_authority,
        )
        .map_err(|error| JSubmitError::Hanko(error.to_string()))?;
        // Consensus and durable state retain one full proof envelope. Match
        // TypeScript by applying the optional 65-byte shortcut only at RPC.
        let chain_hanko = compact_hanko_for_chain(&sealed.hanko, &batch_hash)
            .map_err(|error| JSubmitError::Hanko(error.to_string()))?;
        let onchain_nonce = self.entity_nonce(&sealed.entity_id)?;
        if onchain_nonce >= sealed.nonce {
            return Ok(JSubmitPreparation::Resolved(
                JSubmitOutcome::AwaitingAuthenticatedEvidence,
            ));
        }
        if onchain_nonce.checked_add(U256::one()) != Some(sealed.nonce) {
            return Err(JSubmitError::Transaction("entity-nonce-gap"));
        }
        // The exact account/timeout binding must hold before simulation. E2
        // also denotes invalid authority and cannot stand in for this gate.
        self.validate_finalization_chain_time(sealed)?;
        let requires_external_signer = !sealed.batch.external_token_to_reserve.is_empty();
        let submitter_key = if requires_external_signer {
            external_signer_private_key.ok_or(JSubmitError::Transaction("external-signer-key"))?
        } else {
            &self.config.operator_private_key
        };
        let operator = address_of_private_key(submitter_key)
            .ok_or(JSubmitError::Transaction("operator-key"))?;
        if requires_external_signer && operator != sealed.signer_id {
            return Err(JSubmitError::Transaction("external-signer-mismatch"));
        }
        let calldata =
            process_batch_calldata(&sealed.entity_id, &encoded, &chain_hanko, sealed.nonce);
        self.prepare_calldata(
            self.config.depository_address,
            calldata,
            submitter_key,
            fee_overrides,
            payer_nonce,
        )
        .map(JSubmitPreparation::Prepared)
    }

    pub fn receipt_status(
        &self,
        transaction_hash: &Word,
        authenticated: &[ProcessedBatchEvidence],
    ) -> Result<Option<JSubmitOutcome>, JSubmitError> {
        if let Some(evidence) = authenticated
            .iter()
            .find(|event| &event.transaction_hash == transaction_hash)
        {
            return Ok(Some(JSubmitOutcome::Authenticated(evidence.clone())));
        }
        let receipt = self.call("eth_getTransactionReceipt", json!([hex(transaction_hash)]))?;
        if receipt.is_null() {
            return Ok(None);
        }
        let status = quantity(
            receipt
                .get("status")
                .ok_or(JSubmitError::Transaction("receipt-status"))?,
            "receipt-status",
        )?;
        if status.is_zero() {
            return Err(JSubmitError::Transaction("receipt-reverted"));
        }
        let block_number = u64_quantity(
            receipt
                .get("blockNumber")
                .ok_or(JSubmitError::Transaction("receipt-block"))?,
            "receipt-block",
        )?;
        Ok(Some(JSubmitOutcome::MinedAwaitingAuthentication {
            transaction_hash: *transaction_hash,
            block_number,
        }))
    }
}
