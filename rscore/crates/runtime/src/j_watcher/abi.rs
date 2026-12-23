use num_bigint::{BigInt, BigUint, Sign};
use xln_rscore_engine::{AccountSettledEvent, EntityId, JEventMetadata, TokenId};
use xln_rscore_entity_kernel::j_batch::HashLadderWitness;
pub(crate) use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;

use super::receipt::fixed_hex;
use super::types::{ACCOUNT_SETTLED_TOPIC, JWatcherError, MAX_SAFE_INTEGER, RpcLog};

pub(crate) const RESERVE_UPDATED_TOPIC: &str =
    "0xab4d21442efe134c3d0c087e2b687e9593a1c09176f498d37873210cde052c45";
pub(crate) const SECRET_REVEALED_TOPIC: &str =
    "0x47172349c05bf58f7f6a376def3bbc250cd3295a7eead0290d8fa3531c6ca9fb";
pub(crate) const COUNTER_DISPUTE_REGISTERED_TOPIC: &str =
    "0x7307e695ba296613f130e8eeb32f63bd586acf2f079ebf56fcdb8f306ecad3f8";
pub(crate) const DEBT_CREATED_TOPIC: &str =
    "0x56978d6bc8167a25c988d2ebd75ebb3446092e2f58bde00d65917f25aee71b41";
pub(crate) const DEBT_ENFORCED_TOPIC: &str =
    "0xe01b32b8e28f8e86247102729966a946377fa0bdf0e5f26515c2784e3309ab05";
pub(crate) const DEBT_FORGIVEN_TOPIC: &str =
    "0x06d1c6c555988787b444c60a7950da22c166ee53650221b9fa4d81602e94e226";
pub(crate) const DISPUTE_FINALIZED_TOPIC: &str =
    "0x211cce47a1dea389179c11248e84447e57b9f449136475f84619b1c60fea3727";
pub(crate) const DISPUTE_STARTED_TOPIC: &str =
    "0xeabf2c0dc74ccf2202f580a38a998d894324d35b6cc2e1249a8b68c030311de6";
pub(crate) const HANKO_BATCH_PROCESSED_TOPIC: &str =
    "0x6ae7376aaf94e00d6598cb4305ba9943f431e6a66da007871ecddb33f054eda3";
pub(crate) const HASH_LADDER_REVEAL_REGISTERED_TOPIC: &str =
    "0x43383aff7de85fd853db6d468b39d3e0ab306de23ee9f4f512bbd5e30a77bf4a";
pub(crate) const FOUNDATION_BOOTSTRAPPED_TOPIC: &str =
    "0xb0887eed9a1aa3118afaf26b345c629ec7b797fb3d121bbd5dd62580b361c9bd";
pub(crate) const ENTITY_REGISTERED_TOPIC: &str =
    "0xc9234525033c1ac098f69b4dc192ce416b13f69ec0b6de127022496be73337fd";
pub(crate) const BOARD_ACTIVATED_TOPIC: &str =
    "0xecab5baadb448a4c71ebf102c46ca76619f9ab86f3afeb7797f4e2613cab799f";
pub(crate) const ENTITY_REGISTRY_ACTION_EXECUTED_TOPIC: &str =
    "0xe224fd6ef14cede195ecfc899648a0b6403d2ed61ef1cb3e4f9909de329f3bee";
pub(crate) const ENTITY_REGISTRY_ACTION_CANCELLED_TOPIC: &str =
    "0x846fa7f108645624bd33537cc099e59d6ae72b4543194c0176feb36aee43e3e8";
pub(crate) const ERC20_TRANSFER_TOPIC: &str =
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
pub(crate) const ERC20_APPROVAL_TOPIC: &str =
    "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ContractEventKind {
    AccountSettled,
    ReserveUpdated,
    SecretRevealed,
    DisputeStarted,
    DisputeFinalized,
    CounterDisputeRegistered,
    HashLadderRevealRegistered,
    DebtCreated,
    DebtEnforced,
    DebtForgiven,
    HankoBatchProcessed,
    FoundationBootstrapped,
    EntityRegistered,
    BoardActivated,
    EntityRegistryActionExecuted,
    EntityRegistryActionCancelled,
    Erc20Transfer,
    Erc20Approval,
}

pub(crate) fn event_kind(log: &RpcLog) -> Result<Option<ContractEventKind>, JWatcherError> {
    let Some(topic) = log.topics.first() else {
        return Ok(None);
    };
    fixed_hex::<32>(topic, "logTopic")?;
    let topic = topic.to_ascii_lowercase();
    let kind = match topic.as_str() {
        RESERVE_UPDATED_TOPIC => ContractEventKind::ReserveUpdated,
        SECRET_REVEALED_TOPIC => ContractEventKind::SecretRevealed,
        COUNTER_DISPUTE_REGISTERED_TOPIC => ContractEventKind::CounterDisputeRegistered,
        DEBT_CREATED_TOPIC => ContractEventKind::DebtCreated,
        DEBT_ENFORCED_TOPIC => ContractEventKind::DebtEnforced,
        DEBT_FORGIVEN_TOPIC => ContractEventKind::DebtForgiven,
        DISPUTE_FINALIZED_TOPIC => ContractEventKind::DisputeFinalized,
        DISPUTE_STARTED_TOPIC => ContractEventKind::DisputeStarted,
        HANKO_BATCH_PROCESSED_TOPIC => ContractEventKind::HankoBatchProcessed,
        HASH_LADDER_REVEAL_REGISTERED_TOPIC => ContractEventKind::HashLadderRevealRegistered,
        FOUNDATION_BOOTSTRAPPED_TOPIC => ContractEventKind::FoundationBootstrapped,
        ENTITY_REGISTERED_TOPIC => ContractEventKind::EntityRegistered,
        BOARD_ACTIVATED_TOPIC => ContractEventKind::BoardActivated,
        ENTITY_REGISTRY_ACTION_EXECUTED_TOPIC => ContractEventKind::EntityRegistryActionExecuted,
        ENTITY_REGISTRY_ACTION_CANCELLED_TOPIC => ContractEventKind::EntityRegistryActionCancelled,
        ERC20_TRANSFER_TOPIC => ContractEventKind::Erc20Transfer,
        ERC20_APPROVAL_TOPIC => ContractEventKind::Erc20Approval,
        _ if fixed_hex::<32>(topic.as_str(), "logTopic")? == ACCOUNT_SETTLED_TOPIC => {
            ContractEventKind::AccountSettled
        }
        _ => return Ok(None),
    };
    Ok(Some(kind))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StaticEventWords {
    pub topics: Vec<[u8; 32]>,
    pub data: Vec<[u8; 32]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DisputeStartedLog {
    pub sender: EntityId,
    pub counterentity: EntityId,
    pub nonce: BigUint,
    pub proposer_is_left: bool,
    pub proofbody_hash: [u8; 32],
    pub watch_seed: [u8; 32],
    pub proofbody: Vec<u8>,
    pub starter_initial_arguments: Vec<u8>,
    pub starter_counter_arguments: Vec<u8>,
    pub starter_counter_proof_commitment: [u8; 32],
    pub dispute_timeout: u64,
    pub dispute_start_timestamp: u64,
    pub left_response_seconds: u64,
    pub right_response_seconds: u64,
}

fn fixed_token(token: &ethabi::Token, field: &'static str) -> Result<[u8; 32], JWatcherError> {
    let ethabi::Token::FixedBytes(bytes) = token else {
        return Err(JWatcherError::EventAbi(field));
    };
    bytes
        .as_slice()
        .try_into()
        .map_err(|_| JWatcherError::EventAbi(field))
}

fn bytes_token(token: &ethabi::Token, field: &'static str) -> Result<Vec<u8>, JWatcherError> {
    let ethabi::Token::Bytes(bytes) = token else {
        return Err(JWatcherError::EventAbi(field));
    };
    Ok(bytes.clone())
}

fn uint_token(token: &ethabi::Token, field: &'static str) -> Result<BigUint, JWatcherError> {
    let ethabi::Token::Uint(value) = token else {
        return Err(JWatcherError::EventAbi(field));
    };
    let mut bytes = [0_u8; 32];
    value.to_big_endian(&mut bytes);
    Ok(BigUint::from_bytes_be(&bytes))
}

fn safe_token(token: &ethabi::Token, field: &'static str) -> Result<u64, JWatcherError> {
    let value = uint_token(token, field)?;
    let bytes = value.to_bytes_be();
    if bytes.len() > 8 {
        return Err(JWatcherError::SafeInteger(field));
    }
    let value = bytes
        .iter()
        .fold(0_u64, |total, byte| (total << 8) | u64::from(*byte));
    if value > MAX_SAFE_INTEGER {
        return Err(JWatcherError::SafeInteger(field));
    }
    Ok(value)
}

pub(crate) fn decode_dispute_started(log: &RpcLog) -> Result<DisputeStartedLog, JWatcherError> {
    if log.topics.len() != 4 || event_kind(log)? != Some(ContractEventKind::DisputeStarted) {
        return Err(JWatcherError::EventAbi("disputeStartedTopics"));
    }
    let bytes = super::receipt::parse_hex(&log.data, None, "disputeStartedData")?;
    let params = [
        ethabi::ParamType::Bool,
        ethabi::ParamType::FixedBytes(32),
        ethabi::ParamType::FixedBytes(32),
        ethabi::ParamType::Bytes,
        ethabi::ParamType::Bytes,
        ethabi::ParamType::FixedBytes(32),
        ethabi::ParamType::Uint(256),
        ethabi::ParamType::Uint(256),
        ethabi::ParamType::Uint(32),
        ethabi::ParamType::Uint(32),
        ethabi::ParamType::Bytes,
    ];
    let values = ethabi::decode(&params, &bytes)
        .map_err(|_| JWatcherError::EventAbi("disputeStartedData"))?;
    if ethabi::encode(&values) != bytes {
        return Err(JWatcherError::EventAbi("disputeStartedCanonical"));
    }
    let proposer_is_left = match &values[0] {
        ethabi::Token::Bool(value) => *value,
        _ => return Err(JWatcherError::EventAbi("proposerIsLeft")),
    };
    Ok(DisputeStartedLog {
        sender: entity_word_value(
            &fixed_hex::<32>(&log.topics[1], "disputeSender")?,
            "disputeSender",
        )?,
        counterentity: entity_word_value(
            &fixed_hex::<32>(&log.topics[2], "disputeCounterentity")?,
            "disputeCounterentity",
        )?,
        nonce: uint(&fixed_hex::<32>(&log.topics[3], "disputeNonce")?),
        proposer_is_left,
        proofbody_hash: fixed_token(&values[1], "proofbodyHash")?,
        proofbody: bytes_token(&values[10], "proofbody")?,
        watch_seed: fixed_token(&values[2], "watchSeed")?,
        starter_initial_arguments: bytes_token(&values[3], "starterInitialArguments")?,
        starter_counter_arguments: bytes_token(&values[4], "starterCounterArguments")?,
        starter_counter_proof_commitment: fixed_token(&values[5], "starterCounterProofCommitment")?,
        dispute_timeout: safe_token(&values[6], "disputeTimeout")?,
        dispute_start_timestamp: safe_token(&values[7], "disputeStartTimestamp")?,
        left_response_seconds: safe_token(&values[8], "leftResponseSeconds")?,
        right_response_seconds: safe_token(&values[9], "rightResponseSeconds")?,
    })
}

pub(crate) fn decode_static_words(
    log: &RpcLog,
    topic_count: usize,
    data_count: usize,
) -> Result<StaticEventWords, JWatcherError> {
    if log.topics.len() != topic_count + 1 {
        return Err(JWatcherError::EventAbi("topics"));
    }
    let bytes = super::receipt::parse_hex(&log.data, Some(data_count * 32), "eventData")?;
    let topics = log
        .topics
        .iter()
        .skip(1)
        .map(|topic| fixed_hex::<32>(topic, "eventTopic"))
        .collect::<Result<Vec<_>, _>>()?;
    let data = bytes
        .chunks_exact(32)
        .map(|word| word.try_into().map_err(|_| JWatcherError::EventAbi("word")))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(StaticEventWords { topics, data })
}

impl StaticEventWords {
    /// The data of `HashLadderRevealRegistered`: the second of the raise and the witness.
    pub(crate) fn hash_ladder_reveal(&self) -> Result<(u64, HashLadderWitness), JWatcherError> {
        let [raised_at, fill_ratio, full_secret, reveals @ ..] = self.data.as_slice() else {
            return Err(JWatcherError::EventAbi("hashLadderDomain"));
        };
        let witness = HashLadderWitness {
            fill_ratio: u16::try_from(safe_uint(fill_ratio, "fillRatio")?)
                .map_err(|_| JWatcherError::SafeInteger("fillRatio"))?,
            full_secret: *full_secret,
            reveals: reveals
                .try_into()
                .map_err(|_| JWatcherError::EventAbi("hashLadderDomain"))?,
        };
        let raised_at = safe_uint(raised_at, "raisedAt")?;
        if witness.fill_ratio == 0 || raised_at == 0 {
            return Err(JWatcherError::EventAbi("hashLadderDomain"));
        }
        Ok((raised_at, witness))
    }
}

pub(crate) fn uint(word: &[u8; 32]) -> BigUint {
    BigUint::from_bytes_be(word)
}

pub(crate) fn bigint(word: &[u8; 32]) -> BigInt {
    BigInt::from_bytes_be(Sign::Plus, word)
}

pub(crate) fn safe_uint(word: &[u8; 32], field: &'static str) -> Result<u64, JWatcherError> {
    let value = uint(word);
    let raw = value.to_bytes_be();
    if raw.len() > 8 {
        return Err(JWatcherError::SafeInteger(field));
    }
    let result = raw
        .iter()
        .fold(0_u64, |total, byte| (total << 8) | u64::from(*byte));
    if result > MAX_SAFE_INTEGER {
        return Err(JWatcherError::SafeInteger(field));
    }
    Ok(result)
}

pub(crate) fn address_word(
    word: &[u8; 32],
    field: &'static str,
) -> Result<[u8; 20], JWatcherError> {
    if word[..12] != [0_u8; 12] {
        return Err(JWatcherError::EventAbi(field));
    }
    word[12..]
        .try_into()
        .map_err(|_| JWatcherError::EventAbi(field))
}

pub(crate) fn entity_word_value(
    word: &[u8; 32],
    field: &'static str,
) -> Result<EntityId, JWatcherError> {
    EntityId::parse(&hex(word)).map_err(|error| JWatcherError::Account(format!("{field}:{error}")))
}

#[cfg(test)]
mod catalog_tests {
    use sha3::{Digest, Keccak256};

    use super::*;

    #[test]
    fn topics_match_the_canonical_solidity_event_signatures() {
        let vectors = [
            (
                "ReserveUpdated(bytes32,uint256,uint256)",
                RESERVE_UPDATED_TOPIC,
            ),
            (
                "SecretRevealed(bytes32,bytes32,bytes32)",
                SECRET_REVEALED_TOPIC,
            ),
            (
                "CounterDisputeRegistered(bytes32,bytes32,uint256,bool,bytes32,bytes)",
                COUNTER_DISPUTE_REGISTERED_TOPIC,
            ),
            (
                "DebtCreated(bytes32,bytes32,uint256,(uint256,uint256),uint256,uint256)",
                DEBT_CREATED_TOPIC,
            ),
            (
                "DebtEnforced(bytes32,bytes32,uint256,uint256,(uint256,uint256),uint256)",
                DEBT_ENFORCED_TOPIC,
            ),
            (
                "DebtForgiven(bytes32,bytes32,uint256,(uint256,uint256),uint256)",
                DEBT_FORGIVEN_TOPIC,
            ),
            (
                "DisputeFinalized(bytes32,bytes32,uint256,bytes32,bytes32,bytes,(bytes32,uint256,bool,bool,bytes32,bytes,bytes))",
                DISPUTE_FINALIZED_TOPIC,
            ),
            (
                "DisputeStarted(bytes32,bytes32,uint256,bool,bytes32,bytes32,bytes,bytes,bytes32,uint256,uint256,uint32,uint32,bytes)",
                DISPUTE_STARTED_TOPIC,
            ),
            (
                "HankoBatchProcessed(bytes32,bytes32,uint256)",
                HANKO_BATCH_PROCESSED_TOPIC,
            ),
            (
                "HashLadderRevealRegistered(bytes32,uint256,uint16,bytes32,bytes32[4])",
                HASH_LADDER_REVEAL_REGISTERED_TOPIC,
            ),
            (
                "FoundationBootstrapped(address,bytes32,uint256,uint256)",
                FOUNDATION_BOOTSTRAPPED_TOPIC,
            ),
            (
                "EntityRegistered(bytes32,uint256,bytes32)",
                ENTITY_REGISTERED_TOPIC,
            ),
            (
                "BoardActivated(bytes32,bytes32,bytes32,uint256,uint256,bytes)",
                BOARD_ACTIVATED_TOPIC,
            ),
            (
                "EntityRegistryActionExecuted(bytes32,uint256,bytes32,uint8)",
                ENTITY_REGISTRY_ACTION_EXECUTED_TOPIC,
            ),
            (
                "EntityRegistryActionCancelled(bytes32,uint256,bytes32,uint8,bytes32)",
                ENTITY_REGISTRY_ACTION_CANCELLED_TOPIC,
            ),
            ("Transfer(address,address,uint256)", ERC20_TRANSFER_TOPIC),
            ("Approval(address,address,uint256)", ERC20_APPROVAL_TOPIC),
        ];
        for (signature, expected) in vectors {
            assert_eq!(
                format!("0x{}", hex::encode(Keccak256::digest(signature))),
                expected
            );
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DecodedSettlement {
    pub left: EntityId,
    pub right: EntityId,
    pub token_id: TokenId,
    pub left_reserve: BigInt,
    pub right_reserve: BigInt,
    pub collateral: BigInt,
    pub ondelta: BigInt,
    pub nonce: u64,
}

pub(crate) fn is_account_settled(log: &RpcLog) -> Result<bool, JWatcherError> {
    let Some(topic) = log.topics.first() else {
        return Ok(false);
    };
    Ok(fixed_hex::<32>(topic, "logTopic")? == ACCOUNT_SETTLED_TOPIC)
}

pub(crate) fn decode_account_settled(
    log: &RpcLog,
) -> Result<Vec<DecodedSettlement>, JWatcherError> {
    if log.topics.len() != 1 || !is_account_settled(log)? {
        return Err(JWatcherError::AccountSettledAbi("topics"));
    }
    let bytes = super::receipt::parse_hex(&log.data, None, "accountSettledData")?;
    let array = offset(&bytes, 0, "rootOffset")?;
    let count = usize_word(&bytes, array, "settlementCount")?;
    let heads = add(array, 32, "settlementHeads")?;
    let mut output = Vec::new();
    for index in 0..count {
        let relative = offset(
            &bytes,
            add(heads, mul(index, 32)?, "settlementOffset")?,
            "settlementOffset",
        )?;
        let base = add(heads, relative, "settlementBase")?;
        output.extend(decode_settlement(&bytes, base)?);
    }
    Ok(output)
}

fn decode_settlement(bytes: &[u8], base: usize) -> Result<Vec<DecodedSettlement>, JWatcherError> {
    let left = entity_word(bytes, base, "left")?;
    let right = entity_word(bytes, add(base, 32, "right")?, "right")?;
    let tokens_offset = offset(bytes, add(base, 64, "tokensOffset")?, "tokensOffset")?;
    let nonce = safe_word(bytes, add(base, 96, "nonce")?, "nonce")?;
    let tokens_base = add(base, tokens_offset, "tokensBase")?;
    let count = usize_word(bytes, tokens_base, "tokenCount")?;
    let rows = add(tokens_base, 32, "tokenRows")?;
    (0..count)
        .map(|index| {
            decode_token(
                bytes,
                add(rows, mul(index, 192)?, "tokenRow")?,
                &left,
                &right,
                nonce,
            )
        })
        .collect()
}

fn decode_token(
    bytes: &[u8],
    base: usize,
    left: &EntityId,
    right: &EntityId,
    nonce: u64,
) -> Result<DecodedSettlement, JWatcherError> {
    let token = unsigned_word(bytes, base, "tokenId")?;
    let token_bytes = token.to_bytes_be();
    if token_bytes.len() > 2 {
        return Err(JWatcherError::AccountSettledToken(token.to_string()));
    }
    let token_value = token_bytes
        .iter()
        .fold(0_u32, |value, byte| (value << 8) | u32::from(*byte));
    let token_id =
        TokenId::new(token_value).map_err(|error| JWatcherError::Account(error.to_string()))?;
    Ok(DecodedSettlement {
        left: left.clone(),
        right: right.clone(),
        token_id,
        left_reserve: unsigned_bigint(bytes, add(base, 32, "leftReserve")?, "leftReserve")?,
        right_reserve: unsigned_bigint(bytes, add(base, 64, "rightReserve")?, "rightReserve")?,
        collateral: unsigned_bigint(bytes, add(base, 96, "collateral")?, "collateral")?,
        ondelta: (signed_bigint(bytes, add(base, 128, "ondeltaHigh")?, "ondeltaHigh")? << 256_u32)
            + unsigned_bigint(bytes, add(base, 160, "ondeltaLow")?, "ondeltaLow")?,
        nonce,
    })
}

pub(crate) fn into_event(
    value: DecodedSettlement,
    block_number: u64,
    block_hash: [u8; 32],
    transaction_hash: [u8; 32],
    log_index: u64,
    event_index: Option<u64>,
) -> AccountSettledEvent {
    AccountSettledEvent {
        metadata: JEventMetadata {
            block_number: Some(block_number),
            block_hash: Some(block_hash),
            transaction_hash: Some(transaction_hash),
            log_index: Some(log_index),
            event_index,
        },
        left_entity: value.left,
        right_entity: value.right,
        token_id: value.token_id,
        left_reserve: value.left_reserve,
        right_reserve: value.right_reserve,
        collateral: value.collateral,
        ondelta: value.ondelta,
        nonce: value.nonce,
    }
}

fn word<'a>(bytes: &'a [u8], start: usize, field: &'static str) -> Result<&'a [u8], JWatcherError> {
    let end = add(start, 32, field)?;
    bytes
        .get(start..end)
        .ok_or(JWatcherError::AccountSettledAbi(field))
}

fn unsigned_word(
    bytes: &[u8],
    start: usize,
    field: &'static str,
) -> Result<BigUint, JWatcherError> {
    Ok(BigUint::from_bytes_be(word(bytes, start, field)?))
}

fn unsigned_bigint(
    bytes: &[u8],
    start: usize,
    field: &'static str,
) -> Result<BigInt, JWatcherError> {
    Ok(BigInt::from_bytes_be(
        Sign::Plus,
        word(bytes, start, field)?,
    ))
}

fn signed_bigint(bytes: &[u8], start: usize, field: &'static str) -> Result<BigInt, JWatcherError> {
    Ok(BigInt::from_signed_bytes_be(word(bytes, start, field)?))
}

fn safe_word(bytes: &[u8], start: usize, field: &'static str) -> Result<u64, JWatcherError> {
    let value = unsigned_word(bytes, start, field)?;
    let raw = value.to_bytes_be();
    if raw.len() > 8 {
        return Err(JWatcherError::AccountSettledNonce(value.to_string()));
    }
    let result = raw
        .iter()
        .fold(0_u64, |total, byte| (total << 8) | u64::from(*byte));
    if result > MAX_SAFE_INTEGER {
        return Err(JWatcherError::AccountSettledNonce(value.to_string()));
    }
    Ok(result)
}

fn usize_word(bytes: &[u8], start: usize, field: &'static str) -> Result<usize, JWatcherError> {
    let value = unsigned_word(bytes, start, field)?;
    let raw = value.to_bytes_be();
    if raw.len() > std::mem::size_of::<usize>() {
        return Err(JWatcherError::AccountSettledAbi(field));
    }
    Ok(raw
        .iter()
        .fold(0_usize, |total, byte| (total << 8) | usize::from(*byte)))
}

fn offset(bytes: &[u8], start: usize, field: &'static str) -> Result<usize, JWatcherError> {
    let value = usize_word(bytes, start, field)?;
    if !value.is_multiple_of(32) {
        return Err(JWatcherError::AccountSettledAbi(field));
    }
    Ok(value)
}

fn entity_word(bytes: &[u8], start: usize, field: &'static str) -> Result<EntityId, JWatcherError> {
    let raw: [u8; 32] = word(bytes, start, field)?
        .try_into()
        .map_err(|_| JWatcherError::AccountSettledAbi(field))?;
    EntityId::parse(&hex(&raw)).map_err(|error| JWatcherError::Account(error.to_string()))
}

fn add(left: usize, right: usize, field: &'static str) -> Result<usize, JWatcherError> {
    left.checked_add(right)
        .ok_or(JWatcherError::AccountSettledAbi(field))
}

fn mul(left: usize, right: usize) -> Result<usize, JWatcherError> {
    left.checked_mul(right)
        .ok_or(JWatcherError::AccountSettledAbi("lengthOverflow"))
}

/// Contract Uint512 uses a high word followed by a low word; event state remains BigInt.
pub(crate) fn uint512(high: &[u8; 32], low: &[u8; 32]) -> BigInt {
    (bigint(high) << 256_u32) + bigint(low)
}

#[cfg(test)]
mod money_event_tests {
    use super::*;
    use serde_json::json;
    fn log(topics: &[&str], data: &str) -> RpcLog {
        RpcLog {
            address: format!("0x{}", "11".repeat(20)),
            topics: topics.iter().map(|s| (*s).into()).collect(),
            data: data.into(),
            block_number: json!("0x2a"),
            block_hash: format!("0x{}", "22".repeat(32)),
            transaction_hash: format!("0x{}", "33".repeat(32)),
            transaction_index: json!("0x0"),
            log_index: Some(json!("0x0")),
            index: None,
            removed: Some(false),
        }
    }
    #[test]
    fn account_settled_int512_rows_match_compiled_solidity_ethers_event() {
        // Independently encoded with the compiled Account.sol ABI; two rows detect stride mistakes.
        let event = log(
            &["0x0f6fd032d913fef8dbe7c7c56a32bdf3a1f7dfe48663d4af3f0974dcfcadfbdd"],
            "0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000000700000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000001ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff000000000000000000000000000000000000000000000000000000000000000700000000000000000000000000000000000000000000000000000000000000090000000000000000000000000000000000000000000000000000000000000000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000380000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        );
        let rows = decode_account_settled(&event).expect("canonical event");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].token_id.get(), 1);
        assert_eq!(rows[0].ondelta, (BigInt::from(1) << 256_u32) - 1);
        assert_eq!(rows[0].left_reserve, (BigInt::from(1) << 256_u32) - 1);
        assert_eq!(rows[1].token_id.get(), 2);
        assert_eq!(rows[1].ondelta, -(BigInt::from(1) << 511_u32));
        assert_eq!(rows[1].collateral, BigInt::from(3));
        assert_eq!(rows[1].nonce, 7);
        let mut old = event;
        old.topics[0] = "0x784575545124eef27f8fcc1472fb5f2483beb9cc23e6fe3dbf588eb7bd501f7c".into();
        assert!(
            decode_account_settled(&old).is_err(),
            "old deployment event is not new ABI"
        );
    }
    #[test]
    fn retired_money_topics_halt_only_the_configured_depository() {
        let depository = [0x11; 20];
        let unrelated = [0x22; 20];
        for topic in [
            "0x784575545124eef27f8fcc1472fb5f2483beb9cc23e6fe3dbf588eb7bd501f7c",
            "0xae767eeb0c57abd46e2e0b422895ba3b89372fbd0510a58f00d996faf66f027d",
            "0x1ffe8e6348fe244a8988797c02b57999821149e7b25c9f93a85c77819efdde67",
            "0x0971ac81b80f99fe0089c3fbe4af4fa1148f2ce78bc6345e76b05be73500de1f",
            "0xf77919d8ab0bbcbc7feb0269986072624ad50811e07c7a87aa97e234ad7717db",
        ] {
            let event = log(&[topic], "0x");
            assert!(
                matches!(require_current_depository_money_abi(&event, &depository, &depository),
                Err(JWatcherError::RetiredMoneyAbi { address, topic: rejected })
                    if address == hex(&depository) && rejected == topic)
            );
            require_current_depository_money_abi(&event, &unrelated, &depository)
                .expect("an unrelated emitter cannot force migration halt");
            assert_eq!(event_kind(&event).expect("unknown topic"), None);
        }
    }
    #[test]
    fn debt_created_preserves_uint512_magnitude_and_index() {
        let event = log(
            &[
                "0x56978d6bc8167a25c988d2ebd75ebb3446092e2f58bde00d65917f25aee71b41",
                "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "0x0000000000000000000000000000000000000000000000000000000000000001",
            ],
            "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000007",
        );
        assert_eq!(
            event_kind(&event).expect("kind"),
            Some(ContractEventKind::DebtCreated)
        );
        let words = decode_static_words(&event, 3, 4).expect("wide static event");
        assert_eq!(
            uint512(&words.data[0], &words.data[1]),
            (BigInt::from(1) << 512_u32) - 1
        );
        assert_eq!(safe_uint(&words.data[2], "debtIndex").expect("index"), 2);
        assert_eq!(bigint(&words.data[3]), BigInt::from(7));
        assert!(
            decode_static_words(&event, 3, 3).is_err(),
            "pre-debtSeq event width rejected"
        );
        assert!(
            decode_static_words(&event, 3, 2).is_err(),
            "old scalar event width rejected"
        );
    }
}

/// Old deployment events must stop migration before the cursor advances. Restrict
/// this fence to the configured Depository: an unrelated token may emit any topic.
pub(crate) fn require_current_depository_money_abi(
    log: &RpcLog,
    address: &[u8; 20],
    depository: &[u8; 20],
) -> Result<(), JWatcherError> {
    if address != depository {
        return Ok(());
    }
    let Some(topic) = log.topics.first() else {
        return Ok(());
    };
    let topic = topic.to_ascii_lowercase();
    if matches!(
        topic.as_str(),
        "0x784575545124eef27f8fcc1472fb5f2483beb9cc23e6fe3dbf588eb7bd501f7c"
            | "0xae767eeb0c57abd46e2e0b422895ba3b89372fbd0510a58f00d996faf66f027d"
            | "0x1ffe8e6348fe244a8988797c02b57999821149e7b25c9f93a85c77819efdde67"
            | "0x0971ac81b80f99fe0089c3fbe4af4fa1148f2ce78bc6345e76b05be73500de1f"
            // DebtCreated before debtSeq: its queue generation is unknowable.
            | "0xf77919d8ab0bbcbc7feb0269986072624ad50811e07c7a87aa97e234ad7717db"
            | "0xb3a65f8a2fc99051b8235a54207bb2434556eb7682695e9374cf539c9ba453a7"
            | "0x6d46d52b5fda2a9055705ba74bf5e95807cfa39decf819cdfeaa14f9b2ba346a"
            | "0xdf1d21d89097ae482123e351724eb4c07eb3b9319a0e116643d815958aea1609"
    ) {
        return Err(JWatcherError::RetiredMoneyAbi {
            address: hex(address),
            topic,
        });
    }
    Ok(())
}

pub(crate) fn decode_dynamic_log(
    log: &RpcLog,
    topic_count: usize,
    params: &[ethabi::ParamType],
) -> Result<Vec<ethabi::Token>, JWatcherError> {
    if log.topics.len() != topic_count + 1 {
        return Err(JWatcherError::EventAbi("topics"));
    }
    let bytes = super::receipt::parse_hex(&log.data, None, "eventData")?;
    let values =
        ethabi::decode(params, &bytes).map_err(|_| JWatcherError::EventAbi("eventData"))?;
    if ethabi::encode(&values) != bytes {
        return Err(JWatcherError::EventAbi("eventCanonical"));
    }
    Ok(values)
}

pub(crate) fn token_word(value: &ethabi::Token) -> Result<[u8; 32], JWatcherError> {
    fixed_token(value, "disputeWord")
}
pub(crate) fn token_bytes(value: &ethabi::Token) -> Result<Vec<u8>, JWatcherError> {
    bytes_token(value, "disputeBytes")
}
pub(crate) fn token_bool(value: &ethabi::Token) -> Result<bool, JWatcherError> {
    match value {
        ethabi::Token::Bool(value) => Ok(*value),
        _ => Err(JWatcherError::EventAbi("disputeBool")),
    }
}
