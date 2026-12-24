use ethabi::{Token, ethereum_types::U256};
use num_bigint::{BigInt, Sign};
use sha3::{Digest, Keccak256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;
use xln_rscore_protocol::hex_util::{
    decode_canonical_hex_array, decode_canonical_hex_bytes, decode_hex_array_ascii,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue, JS_MAX_SAFE_INTEGER};

use crate::cross_j::trim_ecmascript;
use crate::j_batch::{
    DraftBatchReserveIssue, DraftBatchReserveOpType, EntityAmount, ExternalTokenToReserve, JBatch,
    JBatchFeeOverrides, ReserveToCollateral, ReserveToExternalToken, ReserveToReserve, SentJBatch,
    recovery,
};
#[cfg(test)]
use crate::j_batch::{HashLadderRegistration, HashLadderWitness};
use crate::{
    CanonicalEntityTx, EntityFrameAuthority, EntityFrameEvent, EntityJOutput, EntityKernelError,
    EntityProfile, EntityProposal, EntityProposalVote, EntityStateSlice, EntityTxKind, HashToSign,
    HashType, HubProfile, JBatchState, JBatchStatus, LocalEntityTx, OrderbookConsensusMetadata,
    OrderbookState, SpreadDistribution,
};

const PROFILE_ENTITY_KINDS: &[&str] = &[
    "company",
    "foundation",
    "government",
    "nonprofit",
    "person",
    "protocol",
];
const PROFILE_ENTITY_SECTORS: &[&str] = &[
    "commerce",
    "education",
    "energy",
    "finance",
    "healthcare",
    "infrastructure",
    "media",
    "professional-services",
    "public-sector",
    "real-estate",
    "technology",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LocalEntityControlTx {
    Chat {
        from: String,
        message: String,
    },
    ChatMessage {
        message: String,
    },
    ProfileUpdate(ProfileUpdate),
    E2r(E2r),
    /// A well-typed transfer whose own fields no batch can hold. Decoding keeps it, so a recorded
    /// Runtime input still replays; applying it rejects this one transaction, as TypeScript does.
    Refused {
        kind: &'static str,
        detail: String,
    },
    Propose(EntityPropose),
    Vote(EntityVote),
    R2r {
        receiving_entity: [u8; 32],
        token_id: u64,
        amount: U256,
    },
    R2e {
        receiving_entity: [u8; 32],
        token_id: u64,
        amount: U256,
    },
    R2c {
        receiving_entity: Option<[u8; 32]>,
        counterparty: [u8; 32],
        token_id: u64,
        amount: U256,
    },
    JBroadcast {
        fee_overrides: Option<JBatchFeeOverrides>,
        /// Set by the Entity on a send that nobody signed. It takes less than a send without it, never more.
        automatic: bool,
    },
    JRebroadcast {
        gas_bump_bps: Option<u64>,
    },
    JAbortSentBatch {
        reason: Option<String>,
        requeue_to_current: bool,
    },
    JClearBatch {
        reason: Option<String>,
    },
    MintReserves {
        token_id: u64,
        amount: BigInt,
    },
    EntityRegistryTransfer {
        to: [u8; 20],
        token_id: U256,
        amount: U256,
    },
    EntityRegistryReleaseControlShares {
        recipient: [u8; 20],
        control_amount: U256,
        dividend_amount: U256,
        purpose: String,
    },
    EntityRegistryCancelAction {
        action_hash: [u8; 32],
    },
    EntityRegistryProposeControlBoard(ControlBoardProposal),
    EntityRegistryActivateBoard {
        target_entity_id: [u8; 32],
    },
    InitOrderbookExt(HubProfile),
    SetHubConfig(CanonicalValue),
    SetObservers(Vec<String>),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LocalEntityControlResult {
    /// A separate routed continuation after abort, recorded with the producing frame.
    pub self_broadcast: Option<CanonicalEntityTx>,
    pub j_outputs: Vec<EntityJOutput>,
    pub hashes_to_sign: Vec<HashToSign>,
    pub approved_entity_txs: Vec<LocalEntityTx>,
    pub hub_policy_updated: bool,
    pub envelope_mutations: Vec<(String, crate::AccountEnvelopeMutation)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityPropose {
    pub proposer: String,
    pub action: CanonicalValue,
    pub board_hash: String,
    pub board_epoch: u64,
    pub command_nonce: BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntityVote {
    pub proposal_id: String,
    pub voter: String,
    pub choice: crate::EntityVoteChoice,
    pub comment: Option<String>,
    pub board_hash: String,
    pub board_epoch: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ControlBoardSupporterInput {
    pub entity_id: [u8; 32],
    pub hanko_signature: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ControlBoardProposal {
    pub target_entity_id: [u8; 32],
    pub authority: crate::BoardProposalAuthority,
    pub encoded_board: Vec<u8>,
    pub action_nonce: U256,
    pub supporter_votes: Vec<ControlBoardSupporterInput>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct E2r {
    /// Whose reserve the deposit credits; `None` is this Entity.
    pub target_entity: Option<[u8; 32]>,
    pub contract_text: String,
    pub contract_address: [u8; 20],
    pub token_type: u8,
    pub external_token_id: U256,
    pub internal_token_id: U256,
    pub amount: U256,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileUpdate {
    pub entity_id: String,
    pub pin_public_account: Option<String>,
    pub name: Option<String>,
    pub entity_kind: Option<Option<String>>,
    pub sectors: Option<Vec<String>>,
    pub avatar: Option<String>,
    pub bio: Option<String>,
    pub website: Option<String>,
}

fn invalid(kind: &'static str, detail: impl Into<String>) -> EntityKernelError {
    EntityKernelError::local(kind, detail)
}

fn number(value: u64) -> Result<CanonicalValue, EntityKernelError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|error| invalid("canonicalNumber", error.to_string()))
}

fn object<'a>(
    value: &'a CanonicalValue,
    kind: &'static str,
    field: &'static str,
) -> Result<&'a [(String, CanonicalValue)], EntityKernelError> {
    match value {
        CanonicalValue::Object(entries) => Ok(entries),
        _ => Err(invalid(kind, format!("{field}:OBJECT"))),
    }
}

fn field<'a>(entries: &'a [(String, CanonicalValue)], name: &str) -> Option<&'a CanonicalValue> {
    entries
        .iter()
        .find_map(|(key, value)| (key == name).then_some(value))
}

fn string(
    entries: &[(String, CanonicalValue)],
    name: &'static str,
    kind: &'static str,
) -> Result<String, EntityKernelError> {
    match field(entries, name) {
        Some(CanonicalValue::String(value)) => Ok(value.clone()),
        _ => Err(invalid(kind, format!("{name}:STRING"))),
    }
}

fn optional_string(
    entries: &[(String, CanonicalValue)],
    name: &'static str,
    kind: &'static str,
) -> Result<Option<String>, EntityKernelError> {
    match field(entries, name) {
        None => Ok(None),
        Some(CanonicalValue::String(value)) => Ok(Some(value.clone())),
        _ => Err(invalid(kind, format!("{name}:STRING"))),
    }
}

fn safe_u64(
    entries: &[(String, CanonicalValue)],
    name: &'static str,
    kind: &'static str,
    default: u64,
) -> Result<u64, EntityKernelError> {
    match field(entries, name) {
        None => Ok(default),
        // A canonical number may exceed 2^53-1, but the committed state holds safe integers only.
        Some(CanonicalValue::Number(value)) if value.is_safe_integer() => value
            .as_str()
            .parse()
            .map_err(|_| invalid(kind, format!("{name}:SAFE_UINT"))),
        _ => Err(invalid(kind, format!("{name}:SAFE_UINT"))),
    }
}

fn positive_u256(
    entries: &[(String, CanonicalValue)],
    name: &'static str,
    kind: &'static str,
    optional: bool,
) -> Result<U256, EntityKernelError> {
    let Some(value) = field(entries, name) else {
        return optional
            .then_some(U256::zero())
            .ok_or_else(|| invalid(kind, format!("{name}:MISSING")));
    };
    let CanonicalValue::BigInt(value) = value else {
        return Err(invalid(kind, format!("{name}:BIGINT")));
    };
    if value.sign() == Sign::Minus {
        return Err(invalid(kind, format!("{name}:UINT256")));
    }
    let (_, bytes) = value.to_bytes_be();
    if bytes.len() > 32 {
        return Err(invalid(kind, format!("{name}:UINT256")));
    }
    Ok(U256::from_big_endian(&bytes))
}

pub(crate) fn fixed_hex<const N: usize>(
    value: &str,
    kind: &'static str,
    name: &str,
) -> Result<[u8; N], EntityKernelError> {
    decode_hex_array_ascii(value).ok_or_else(|| invalid(kind, format!("{name}:HEX")))
}

fn hex_bytes(value: &str, kind: &'static str, name: &str) -> Result<Vec<u8>, EntityKernelError> {
    decode_canonical_hex_bytes(value)
        .filter(|bytes| !bytes.is_empty())
        .ok_or_else(|| invalid(kind, format!("{name}:HEX")))
}

/// Depository `TypeERC721` (`jurisdictions/solidity/Types.sol`).
const TOKEN_TYPE_ERC721: u8 = 1;

fn decode_e2r(
    entries: &[(String, CanonicalValue)],
) -> Result<LocalEntityControlTx, EntityKernelError> {
    let refuse = |detail: String| EntityKernelError::rejected("e2r", detail);
    let target_entity = optional_string(entries, "targetEntityId", "e2r")?
        .filter(|target| !target.is_empty())
        .map(|target| {
            // The contract reads a zero recipient as the sender, so it is refused.
            decode_canonical_hex_array(&trim_ecmascript(&target).to_ascii_lowercase())
                .filter(|id| *id != [0; 32])
                .ok_or_else(|| refuse(format!("INVALID_ENTITY_ID:{target}")))
        })
        .transpose()?;
    let contract = string(entries, "contractAddress", "e2r")?;
    let contract_address = decode_hex_array_ascii(&contract)
        .filter(|address| *address != [0; 20])
        .ok_or_else(|| refuse(format!("INVALID_CONTRACT:{contract}")))?;
    let token_type = safe_u64(entries, "tokenType", "e2r", 0)?;
    let external_token_id = positive_u256(entries, "externalTokenId", "e2r", true).ok();
    let (Ok(token_type), Some(external_token_id)) = (u8::try_from(token_type), external_token_id)
    else {
        let external = match field(entries, "externalTokenId") {
            Some(CanonicalValue::BigInt(value)) => value.to_string(),
            _ => "0".into(),
        };
        return Err(refuse(format!("E2R_TOKEN_INVALID:{token_type}:{external}")));
    };
    let amount = positive_u256(entries, "amount", "e2r", false)
        .ok()
        .filter(|amount| !amount.is_zero())
        .ok_or_else(|| refuse("AMOUNT_INVALID".into()))?;
    let internal_token_id = U256::from(safe_u64(entries, "internalTokenId", "e2r", 0)?);
    Ok(LocalEntityControlTx::E2r(E2r {
        target_entity,
        contract_text: contract,
        contract_address,
        token_type,
        external_token_id,
        internal_token_id,
        amount,
    }))
}

pub(crate) fn decode_reserve_tx(
    entries: &[(String, CanonicalValue)],
    kind: EntityTxKind,
) -> Result<LocalEntityControlTx, EntityKernelError> {
    let label = kind.as_str();
    let refuse = |detail: &str| EntityKernelError::rejected(label, detail);
    let entity = |value: &str| {
        decode_canonical_hex_array::<32>(value).ok_or_else(|| refuse("RECEIVING_ENTITY_INVALID"))
    };
    let token_id = safe_u64(entries, "tokenId", label, 0)?;
    let amount = positive_u256(entries, "amount", label, false)
        .ok()
        .filter(|amount| (1..=u64::from(u16::MAX)).contains(&token_id) && !amount.is_zero())
        .ok_or_else(|| refuse("TOKEN_OR_AMOUNT_INVALID"))?;
    match kind {
        EntityTxKind::R2r => Ok(LocalEntityControlTx::R2r {
            receiving_entity: entity(&string(entries, "toEntityId", label)?)?,
            token_id,
            amount,
        }),
        EntityTxKind::R2e => Ok(LocalEntityControlTx::R2e {
            receiving_entity: entity(&string(entries, "receivingEntity", label)?)?,
            token_id,
            amount,
        }),
        EntityTxKind::R2c => {
            // An empty recipient means this Entity, and its spelling is normalized, as in TypeScript.
            let receiving_entity = optional_string(entries, "receivingEntityId", label)?
                .filter(|value| !value.is_empty())
                .map(|value| entity(&trim_ecmascript(&value).to_ascii_lowercase()))
                .transpose()?;
            let counterparty = entity(&string(entries, "counterpartyId", label)?)?;
            if receiving_entity == Some(counterparty) {
                return Err(refuse("ACCOUNT_PARTIES_INVALID"));
            }
            Ok(LocalEntityControlTx::R2c {
                receiving_entity,
                counterparty,
                token_id,
                amount,
            })
        }
        _ => unreachable!(),
    }
}

fn optional_bool(
    entries: &[(String, CanonicalValue)],
    name: &str,
    default: bool,
    kind: &'static str,
) -> Result<bool, EntityKernelError> {
    match field(entries, name) {
        None => Ok(default),
        Some(CanonicalValue::Bool(value)) => Ok(*value),
        _ => Err(invalid(kind, format!("{name}:BOOL"))),
    }
}

fn fee_overrides(
    entries: &[(String, CanonicalValue)],
    kind: &'static str,
) -> Result<Option<JBatchFeeOverrides>, EntityKernelError> {
    const FIELDS: [&str; 3] = ["gasBumpBps", "maxFeePerGasWei", "maxPriorityFeePerGasWei"];
    let Some(value) = field(entries, "feeOverrides") else {
        return Ok(None);
    };
    let fees = object(value, kind, "feeOverrides")?;
    // A restart reads the fees of a signed batch and accepts no unknown field and no empty text.
    if fees.iter().any(|(name, value)| {
        !FIELDS.contains(&name.as_str()) || *value == CanonicalValue::String(String::new())
    }) {
        return Err(invalid(kind, "feeOverrides:FIELDS"));
    }
    let gas_bump_bps = field(fees, "gasBumpBps")
        .map(|_| safe_u64(fees, "gasBumpBps", kind, 0))
        .transpose()?;
    Ok(Some(JBatchFeeOverrides {
        gas_bump_bps,
        max_fee_per_gas_wei: optional_string(fees, "maxFeePerGasWei", kind)?,
        max_priority_fee_per_gas_wei: optional_string(fees, "maxPriorityFeePerGasWei", kind)?,
    }))
}

fn decode_profile(tx: &CanonicalEntityTx) -> Result<LocalEntityControlTx, EntityKernelError> {
    let data = object(
        tx.frame_data()
            .ok_or_else(|| invalid("profile-update", "DATA_MISSING"))?,
        "profile-update",
        "data",
    )?;
    let profile = object(
        field(data, "profile").ok_or_else(|| invalid("profile-update", "profile:MISSING"))?,
        "profile-update",
        "profile",
    )?;
    let entity_kind = match field(profile, "entityKind") {
        None => None,
        Some(CanonicalValue::Null) => Some(None),
        Some(CanonicalValue::String(value)) => Some(Some(value.clone())),
        _ => return Err(invalid("profile-update", "entityKind:STRING_OR_NULL")),
    };
    let sectors = match field(profile, "sectors") {
        None => None,
        Some(CanonicalValue::Array(values)) => Some(
            values
                .iter()
                .map(|value| match value {
                    CanonicalValue::String(value) => Ok(value.clone()),
                    _ => Err(invalid("profile-update", "sectors:STRING_ARRAY")),
                })
                .collect::<Result<Vec<_>, _>>()?,
        ),
        _ => return Err(invalid("profile-update", "sectors:ARRAY")),
    };
    Ok(LocalEntityControlTx::ProfileUpdate(ProfileUpdate {
        entity_id: string(profile, "entityId", "profile-update")?,
        pin_public_account: optional_string(data, "pinPublicAccount", "profile-update")?,
        name: optional_string(profile, "name", "profile-update")?,
        entity_kind,
        sectors,
        avatar: optional_string(profile, "avatar", "profile-update")?,
        bio: optional_string(profile, "bio", "profile-update")?,
        website: optional_string(profile, "website", "profile-update")?,
    }))
}

pub fn decode_local_entity_control_tx(
    tx: &CanonicalEntityTx,
) -> Result<Option<LocalEntityControlTx>, EntityKernelError> {
    let kind = tx.kind.as_str();
    let Some(data) = tx.frame_data() else {
        return Err(invalid(kind, "DATA_MISSING"));
    };
    let entries = object(data, kind, "data")?;
    match tx.kind {
        EntityTxKind::Chat if entries.len() != 2 => Err(invalid(kind, "FIELDS")),
        EntityTxKind::Chat => Ok(Some(LocalEntityControlTx::Chat {
            from: string(entries, "from", "chat")?,
            message: string(entries, "message", "chat")?,
        })),
        EntityTxKind::ChatMessage => Ok(Some(LocalEntityControlTx::ChatMessage {
            message: string(entries, "message", "chatMessage")?,
        })),
        EntityTxKind::ProfileUpdate => decode_profile(tx).map(Some),
        EntityTxKind::E2r => decode_e2r(entries).map(Some),
        EntityTxKind::R2r | EntityTxKind::R2e | EntityTxKind::R2c => {
            let decoded = decode_reserve_tx(entries, tx.kind);
            // A quoted fee needs the live Account shadow, which only the financial path reads.
            // Ignoring the quote here would undercharge.
            if decoded.is_ok() && field(entries, "rebalanceQuoteId").is_some() {
                return Err(invalid(kind, "REBALANCE_QUOTE_REQUIRES_ACCOUNT_PATH"));
            }
            decoded.map(Some)
        }
        EntityTxKind::JBroadcast => Ok(Some(LocalEntityControlTx::JBroadcast {
            fee_overrides: fee_overrides(entries, "j_broadcast")?,
            automatic: match field(entries, "automatic") {
                None => false,
                Some(CanonicalValue::Bool(true)) => true,
                Some(_) => return Err(invalid("j_broadcast", "automatic:VALUE")),
            },
        })),
        EntityTxKind::JRebroadcast => Ok(Some(LocalEntityControlTx::JRebroadcast {
            gas_bump_bps: field(entries, "gasBumpBps")
                .map(|_| safe_u64(entries, "gasBumpBps", "j_rebroadcast", 0))
                .transpose()?
                .map(|value| value.min(20_000)),
        })),
        EntityTxKind::JAbortSentBatch => Ok(Some(LocalEntityControlTx::JAbortSentBatch {
            reason: optional_string(entries, "reason", "j_abort_sent_batch")?,
            requeue_to_current: optional_bool(
                entries,
                "requeueToCurrent",
                true,
                "j_abort_sent_batch",
            )?,
        })),
        EntityTxKind::JClearBatch => Ok(Some(LocalEntityControlTx::JClearBatch {
            reason: optional_string(entries, "reason", "j_clear_batch")?,
        })),
        EntityTxKind::MintReserves => {
            let amount = positive_u256(entries, "amount", "mintReserves", false)?;
            let mut bytes = [0_u8; 32];
            amount.to_big_endian(&mut bytes);
            Ok(Some(LocalEntityControlTx::MintReserves {
                token_id: safe_u64(entries, "tokenId", "mintReserves", 0)?,
                amount: BigInt::from_bytes_be(Sign::Plus, &bytes),
            }))
        }
        EntityTxKind::EntityRegistryTransfer => {
            let amount = positive_u256(entries, "amount", kind, false)?;
            if amount.is_zero() {
                return Err(invalid(kind, "ENTITY_REGISTRY_ACTION_AMOUNT_INVALID"));
            }
            Ok(Some(LocalEntityControlTx::EntityRegistryTransfer {
                to: fixed_hex(&string(entries, "to", kind)?, kind, "to")?,
                token_id: positive_u256(entries, "tokenId", kind, false)?,
                amount,
            }))
        }
        EntityTxKind::EntityRegistryReleaseControlShares => {
            let control_amount = positive_u256(entries, "controlAmount", kind, false)?;
            let dividend_amount = positive_u256(entries, "dividendAmount", kind, false)?;
            if control_amount.is_zero() && dividend_amount.is_zero() {
                return Err(invalid(kind, "ENTITY_REGISTRY_ACTION_RELEASE_AMOUNT_EMPTY"));
            }
            let purpose = string(entries, "purpose", kind)?;
            if purpose.len() > 1_024 {
                return Err(invalid(
                    kind,
                    format!(
                        "ENTITY_REGISTRY_ACTION_PURPOSE_OVERSIZED:{}:1024",
                        purpose.len()
                    ),
                ));
            }
            Ok(Some(
                LocalEntityControlTx::EntityRegistryReleaseControlShares {
                    recipient: fixed_hex(
                        &string(entries, "recipientAddress", kind)?,
                        kind,
                        "recipientAddress",
                    )?,
                    control_amount,
                    dividend_amount,
                    purpose,
                },
            ))
        }
        EntityTxKind::EntityRegistryCancelAction => {
            Ok(Some(LocalEntityControlTx::EntityRegistryCancelAction {
                action_hash: fixed_hex(&string(entries, "actionHash", kind)?, kind, "actionHash")?,
            }))
        }
        EntityTxKind::EntityRegistryProposeControlBoard => {
            let action_nonce = positive_u256(entries, "actionNonce", kind, false)?;
            if action_nonce.is_zero() {
                return Err(invalid(kind, "CONTROL_BOARD_PROPOSAL_NONCE_INVALID"));
            }
            let supporter_votes = match field(entries, "supporterVotes") {
                None => Vec::new(),
                Some(CanonicalValue::Array(values)) if values.len() < 256 => values
                    .iter()
                    .map(|value| {
                        let fields = object(value, kind, "supporterVote")?;
                        if fields.len() != 2 {
                            return Err(invalid(kind, "SUPPORTER_VOTE_FIELDS"));
                        }
                        Ok(ControlBoardSupporterInput {
                            entity_id: fixed_hex(
                                &string(fields, "entityId", kind)?,
                                kind,
                                "supporterVote.entityId",
                            )?,
                            hanko_signature: hex_bytes(
                                &string(fields, "hankoSignature", kind)?,
                                kind,
                                "supporterVote.hankoSignature",
                            )?,
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                Some(CanonicalValue::Array(values)) => {
                    return Err(invalid(
                        kind,
                        format!(
                            "CONTROL_BOARD_PROPOSAL_SUPPORTERS_OVERSIZED:{}",
                            values.len()
                        ),
                    ));
                }
                Some(_) => return Err(invalid(kind, "supporterVotes:ARRAY")),
            };
            Ok(Some(
                LocalEntityControlTx::EntityRegistryProposeControlBoard(ControlBoardProposal {
                    target_entity_id: fixed_hex(
                        &string(entries, "targetEntityId", kind)?,
                        kind,
                        "targetEntityId",
                    )?,
                    authority: match optional_string(entries, "authority", kind)?.as_deref() {
                        Some("board") => crate::BoardProposalAuthority::Board,
                        None | Some("control") => crate::BoardProposalAuthority::Control,
                        Some(_) => {
                            return Err(invalid(kind, "CONTROL_BOARD_PROPOSAL_AUTHORITY_INVALID"));
                        }
                    },
                    encoded_board: field(entries, "board")
                        .and_then(encode_board_record)
                        .ok_or_else(|| invalid(kind, "CONTROL_BOARD_PROPOSAL_BOARD_INVALID"))?,
                    action_nonce,
                    supporter_votes,
                }),
            ))
        }
        EntityTxKind::EntityRegistryActivateBoard => {
            Ok(Some(LocalEntityControlTx::EntityRegistryActivateBoard {
                target_entity_id: fixed_hex(
                    &string(entries, "targetEntityId", kind)?,
                    kind,
                    "targetEntityId",
                )?,
            }))
        }
        EntityTxKind::InitOrderbookExt => {
            const FIELDS: &[&str] = &[
                "name",
                "spreadDistribution",
                "referenceTokenId",
                "usdQuoteAuthorityEntityId",
                "minTradeSize",
            ];
            if entries.len() != FIELDS.len()
                || entries
                    .iter()
                    .any(|(name, _)| !FIELDS.contains(&name.as_str()))
            {
                return Err(invalid(kind, "FIELDS"));
            }
            let spread_entries = field(entries, "spreadDistribution")
                .ok_or_else(|| invalid(kind, "spreadDistribution:MISSING"))
                .and_then(|value| object(value, kind, "spreadDistribution"))?;
            const SPREAD_FIELDS: &[&str] = &[
                "makerBps",
                "takerBps",
                "hubBps",
                "makerReferrerBps",
                "takerReferrerBps",
            ];
            if spread_entries.len() != SPREAD_FIELDS.len()
                || spread_entries
                    .iter()
                    .any(|(name, _)| !SPREAD_FIELDS.contains(&name.as_str()))
            {
                return Err(invalid(kind, "spreadDistribution:FIELDS"));
            }
            let bps = |name| {
                u32::try_from(safe_u64(spread_entries, name, kind, 0)?)
                    .map_err(|_| invalid(kind, format!("{name}:UINT32")))
            };
            let quote_authority = string(entries, "usdQuoteAuthorityEntityId", kind)?;
            let quote_authority = trim_ecmascript(&quote_authority).to_ascii_lowercase();
            fixed_hex::<32>(&quote_authority, kind, "usdQuoteAuthorityEntityId")?;
            let min_trade_size = match field(entries, "minTradeSize") {
                Some(CanonicalValue::BigInt(value)) => value.clone(),
                _ => return Err(invalid(kind, "minTradeSize:BIGINT")),
            };
            Ok(Some(LocalEntityControlTx::InitOrderbookExt(HubProfile {
                entity_id: String::new(),
                name: string(entries, "name", kind)?,
                spread_distribution: SpreadDistribution {
                    maker_bps: bps("makerBps")?,
                    taker_bps: bps("takerBps")?,
                    hub_bps: bps("hubBps")?,
                    maker_referrer_bps: bps("makerReferrerBps")?,
                    taker_referrer_bps: bps("takerReferrerBps")?,
                },
                reference_token_id: u32::try_from(safe_u64(entries, "referenceTokenId", kind, 0)?)
                    .map_err(|_| invalid(kind, "referenceTokenId:UINT32"))?,
                usd_quote_authority_entity_id: quote_authority,
                min_trade_size,
            })))
        }
        EntityTxKind::SetHubConfig => {
            const FIELDS: &[&str] = &[
                "hubName",
                "matchingStrategy",
                "policyVersion",
                "routingFeePPM",
                "baseFee",
                "swapTakerFeeBps",
                "disputeAutoFinalizeMode",
                "minCollateralThreshold",
                "c2rWithdrawSoftLimit",
                "rebalanceBaseFee",
                "rebalanceLiquidityFeeBps",
                "rebalanceGasFee",
                "rebalanceTimeoutMs",
                "termNoticePeriodSeconds",
            ];
            if entries
                .iter()
                .any(|(name, _)| !FIELDS.contains(&name.as_str()))
            {
                return Err(invalid(kind, "HUB_CONFIG_FIELD_UNSUPPORTED"));
            }
            if [
                "c2rWithdrawSoftLimit",
                "rebalanceBaseFee",
                "rebalanceGasFee",
            ]
            .iter()
            .any(|name| field(entries, name).is_some())
            {
                return Err(invalid(
                    kind,
                    "HUB_REBALANCE_TOKENLESS_RAW_OVERRIDE_FORBIDDEN",
                ));
            }
            Ok(Some(LocalEntityControlTx::SetHubConfig(data.clone())))
        }
        EntityTxKind::SetObservers => field(entries, "observers")
            .and_then(crate::entity_tx_schema::observer_list)
            .map(|observers| Some(LocalEntityControlTx::SetObservers(observers)))
            .ok_or_else(|| invalid(kind, "observers:SCHEMA")),
        _ => Ok(None),
    }
}

fn normalized_name(raw: Option<&str>, entity_id: &str) -> String {
    if let Some(name) = raw.map(trim_ecmascript).filter(|name| !name.is_empty()) {
        return name.to_string();
    }
    let suffix = entity_id
        .get(entity_id.len().saturating_sub(4)..)
        .unwrap_or(entity_id);
    format!("Entity {suffix}")
}

fn apply_profile(
    state: &mut EntityStateSlice,
    update: ProfileUpdate,
) -> Result<(), EntityKernelError> {
    if update.entity_id != state.entity_id {
        return Err(invalid(
            "profile-update",
            format!("INVALID_ENTITY:{}:{}", state.entity_id, update.entity_id),
        ));
    }
    let entity_kind = update
        .entity_kind
        .unwrap_or_else(|| state.profile.entity_kind.clone());
    if let Some(kind) = entity_kind.as_deref()
        && !PROFILE_ENTITY_KINDS.contains(&kind)
    {
        return Err(invalid(
            "profile-update",
            format!("ENTITY_KIND_INVALID:{kind}"),
        ));
    }
    let sectors = update
        .sectors
        .unwrap_or_else(|| state.profile.sectors.clone());
    if sectors.len() > 4
        || sectors
            .iter()
            .any(|sector| !PROFILE_ENTITY_SECTORS.contains(&sector.as_str()))
        || sectors.windows(2).any(|pair| pair[0] >= pair[1])
    {
        return Err(invalid("profile-update", "ENTITY_SECTORS_NONCANONICAL"));
    }
    state.profile = EntityProfile {
        name: normalized_name(
            update.name.as_deref().or(Some(&state.profile.name)),
            &state.entity_id,
        ),
        is_hub: state.profile.is_hub,
        entity_kind,
        sectors,
        avatar: update
            .avatar
            .unwrap_or_else(|| state.profile.avatar.clone()),
        bio: update.bio.unwrap_or_else(|| state.profile.bio.clone()),
        website: update
            .website
            .unwrap_or_else(|| state.profile.website.clone()),
    };
    Ok(())
}

fn optional_bigint_field(
    entries: &[(String, CanonicalValue)],
    name: &'static str,
    default: BigInt,
) -> Result<BigInt, EntityKernelError> {
    match field(entries, name) {
        None => Ok(default),
        Some(CanonicalValue::BigInt(value)) => Ok(value.clone()),
        _ => Err(invalid("setHubConfig", format!("{name}:BIGINT"))),
    }
}

fn previous_hub_field<'a>(
    previous: Option<&'a CanonicalValue>,
    name: &str,
) -> Option<&'a CanonicalValue> {
    let CanonicalValue::Object(fields) = previous? else {
        return None;
    };
    field(fields, name)
}

/// A negative (or out-of-range) hub number is the signer's error, and the TS
/// Entity document schema refuses one on every read. Typed reject before
/// mutation; parity: TS buildHubConfig.
fn hub_config_uint(
    entries: &[(String, CanonicalValue)],
    name: &'static str,
    code: &'static str,
    default: u64,
    range: std::ops::RangeInclusive<u64>,
) -> Result<u64, EntityKernelError> {
    let Some(value) = field(entries, name) else {
        return Ok(default);
    };
    let CanonicalValue::Number(number) = value else {
        return Err(invalid("setHubConfig", format!("{name}:SAFE_UINT")));
    };
    let parsed = number
        .as_str()
        .parse::<i128>()
        .map_err(|_| invalid("setHubConfig", format!("{name}:SAFE_UINT")))?;
    match u64::try_from(parsed) {
        Ok(value) if range.contains(&value) => Ok(value),
        _ => Err(EntityKernelError::rejected(
            "setHubConfig",
            format!("{code}:{parsed}"),
        )),
    }
}

/// A negative fee or collateral threshold has no meaning, and the TS Entity
/// document schema refuses one on every read, so committing it bricked the
/// next restart. Typed reject before mutation; parity: TS buildHubConfig.
fn reject_negative_hub_amounts(
    entries: &[(String, CanonicalValue)],
) -> Result<(), EntityKernelError> {
    for (name, code) in [
        ("baseFee", "HUB_CONFIG_BASE_FEE_NEGATIVE"),
        (
            "minCollateralThreshold",
            "HUB_CONFIG_MIN_COLLATERAL_THRESHOLD_NEGATIVE",
        ),
    ] {
        let value = optional_bigint_field(entries, name, BigInt::from(0))?;
        if value.sign() == Sign::Minus {
            return Err(EntityKernelError::rejected(
                "setHubConfig",
                format!("{code}:{value}"),
            ));
        }
    }
    Ok(())
}

/// Token 0 cannot be a quote reference and a negative minimum trade has no
/// meaning; the TS Entity document schema and the Rust snapshot reader refuse
/// both on every read. A spread that does not sum to 100% was silently
/// ignored. Typed reject before mutation;
/// parity: TS rejectInvalidOrderbookProfile (entity/tx/handlers/system/basic.ts).
fn reject_invalid_hub_profile(profile: &HubProfile) -> Result<(), EntityKernelError> {
    let spread = &profile.spread_distribution;
    let total = u64::from(spread.maker_bps)
        + u64::from(spread.taker_bps)
        + u64::from(spread.hub_bps)
        + u64::from(spread.maker_referrer_bps)
        + u64::from(spread.taker_referrer_bps);
    if total != 10_000 {
        return Err(EntityKernelError::rejected(
            "initOrderbookExt",
            format!("ORDERBOOK_SPREAD_DISTRIBUTION_INVALID:{total}"),
        ));
    }
    if profile.reference_token_id == 0 {
        return Err(EntityKernelError::rejected(
            "initOrderbookExt",
            "ORDERBOOK_REFERENCE_TOKEN_INVALID:0",
        ));
    }
    if profile.min_trade_size.sign() == Sign::Minus {
        return Err(EntityKernelError::rejected(
            "initOrderbookExt",
            format!(
                "ORDERBOOK_MIN_TRADE_SIZE_NEGATIVE:{}",
                profile.min_trade_size
            ),
        ));
    }
    Ok(())
}

fn apply_set_hub_config(
    state: &mut EntityStateSlice,
    data: CanonicalValue,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    let entries = object(&data, "setHubConfig", "data")?;
    reject_negative_hub_amounts(entries)?;
    let previous = state.hub_rebalance_config.as_ref();
    let liquidity_fee =
        optional_bigint_field(entries, "rebalanceLiquidityFeeBps", BigInt::from(1_u8))?;
    if liquidity_fee < BigInt::from(0_u8) || liquidity_fee > BigInt::from(10_000_u32) {
        return Err(EntityKernelError::rejected(
            "setHubConfig",
            format!("HUB_REBALANCE_LIQUIDITY_FEE_BPS_INVALID:{liquidity_fee}"),
        ));
    }
    let previous_notice = match previous_hub_field(previous, "termNoticePeriodSeconds") {
        Some(CanonicalValue::Number(value)) => value
            .as_str()
            .parse::<u64>()
            .map_err(|_| invalid("setHubConfig", "HUB_TERM_NOTICE_INVALID"))?,
        None => 2_592_000,
        _ => return Err(invalid("setHubConfig", "HUB_TERM_NOTICE_INVALID")),
    };
    let notice = hub_config_uint(
        entries,
        "termNoticePeriodSeconds",
        "HUB_TERM_NOTICE_INVALID",
        previous_notice,
        1..=9_007_199_254_740,
    )?;
    let previous_liquidity = previous_hub_field(previous, "rebalanceLiquidityFeeBps");
    let fee_policy_changed = previous.is_none()
        || previous_liquidity != Some(&CanonicalValue::BigInt(liquidity_fee.clone()))
        || notice != previous_notice;
    let previous_version = match previous_hub_field(previous, "policyVersion") {
        Some(CanonicalValue::Number(value)) => value
            .as_str()
            .parse::<u64>()
            .map_err(|_| invalid("setHubConfig", "HUB_REBALANCE_POLICY_VERSION_CORRUPT"))?,
        None => 0,
        _ => {
            return Err(invalid(
                "setHubConfig",
                "HUB_REBALANCE_POLICY_VERSION_CORRUPT",
            ));
        }
    };
    let requested_version = field(entries, "policyVersion")
        .map(|_| {
            hub_config_uint(
                entries,
                "policyVersion",
                "HUB_REBALANCE_POLICY_VERSION_INVALID",
                0,
                1..=JS_MAX_SAFE_INTEGER,
            )
        })
        .transpose()?;
    let policy_version = match requested_version {
        Some(requested) if requested < previous_version => {
            return Err(EntityKernelError::rejected(
                "setHubConfig",
                format!("HUB_REBALANCE_POLICY_VERSION_STALE:{requested}<{previous_version}"),
            ));
        }
        Some(requested) if requested == previous_version && fee_policy_changed => {
            return Err(EntityKernelError::rejected(
                "setHubConfig",
                format!("HUB_REBALANCE_POLICY_EQUIVOCATION:version={requested}"),
            ));
        }
        Some(requested) => requested,
        None if previous_version == 0 => 1,
        None if fee_policy_changed => previous_version
            .checked_add(1)
            .ok_or_else(|| invalid("setHubConfig", "POLICY_VERSION_OVERFLOW"))?,
        None => previous_version,
    };
    let hub_name = optional_string(entries, "hubName", "setHubConfig")?
        .map(|name| trim_ecmascript(&name).to_string())
        .filter(|name| !name.is_empty())
        .or_else(|| match previous_hub_field(previous, "hubName") {
            Some(CanonicalValue::String(name)) => Some(name.clone()),
            _ => None,
        });
    let matching_strategy = optional_string(entries, "matchingStrategy", "setHubConfig")?
        .filter(|value| value == "time" || value == "fee")
        .unwrap_or_else(|| "amount".into());
    let dispute_mode = optional_string(entries, "disputeAutoFinalizeMode", "setHubConfig")?
        .unwrap_or_else(|| "auto".into());
    if dispute_mode != "auto" && dispute_mode != "ignore" {
        return Err(invalid("setHubConfig", "disputeAutoFinalizeMode:LITERAL"));
    }
    let routing_fee = hub_config_uint(
        entries,
        "routingFeePPM",
        "HUB_CONFIG_ROUTING_FEE_PPM_NEGATIVE",
        1,
        0..=JS_MAX_SAFE_INTEGER,
    )?;
    let swap_fee = hub_config_uint(
        entries,
        "swapTakerFeeBps",
        "HUB_CONFIG_SWAP_TAKER_FEE_BPS_INVALID",
        0,
        0..=10_000,
    )?;
    let timeout = hub_config_uint(
        entries,
        "rebalanceTimeoutMs",
        "HUB_CONFIG_REBALANCE_TIMEOUT_MS_NEGATIVE",
        10 * 60 * 1_000,
        0..=JS_MAX_SAFE_INTEGER,
    )?;
    let mut config = Vec::new();
    if let Some(name) = hub_name {
        config.push(("hubName".into(), CanonicalValue::String(name)));
    }
    config.extend([
        (
            "matchingStrategy".into(),
            CanonicalValue::String(matching_strategy.clone()),
        ),
        ("policyVersion".into(), number(policy_version)?),
        ("routingFeePPM".into(), number(routing_fee)?),
        (
            "baseFee".into(),
            CanonicalValue::BigInt(optional_bigint_field(entries, "baseFee", BigInt::from(0))?),
        ),
        ("swapTakerFeeBps".into(), number(swap_fee)?),
        ("termNoticePeriodSeconds".into(), number(notice)?),
        (
            "disputeAutoFinalizeMode".into(),
            CanonicalValue::String(dispute_mode),
        ),
        (
            "minCollateralThreshold".into(),
            CanonicalValue::BigInt(optional_bigint_field(
                entries,
                "minCollateralThreshold",
                BigInt::from(0),
            )?),
        ),
        (
            "rebalanceLiquidityFeeBps".into(),
            CanonicalValue::BigInt(liquidity_fee.clone()),
        ),
        ("rebalanceTimeoutMs".into(), number(timeout)?),
    ]);
    state.hub_rebalance_config = Some(CanonicalValue::Object(config));
    state.profile.is_hub = true;
    events.push(EntityFrameEvent::Status {
        message: format!(
            "🏦 Hub config activated: {matching_strategy} strategy v{policy_version}, {routing_fee}ppm routing fee, swapTakerFee={swap_fee}bps, rebalance(base=token-default, liqBps={liquidity_fee}, gas=token-default, c2rWithdrawSoftLimit=token-default)"
        ),
    });
    Ok(())
}

/// `{threshold, validators, shares}` as EntityRegistry bytes.
fn encode_board_record(board: &CanonicalValue) -> Option<Vec<u8>> {
    let CanonicalValue::Object(entries) = board else {
        return None;
    };
    let uint16 = |value: &CanonicalValue| match value {
        CanonicalValue::BigInt(value) => u16::try_from(value).ok(),
        _ => None,
    };
    let CanonicalValue::Array(validators) = field(entries, "validators")? else {
        return None;
    };
    let CanonicalValue::Object(shares) = field(entries, "shares")? else {
        return None;
    };
    if entries.len() != 3 {
        return None;
    }
    crate::board_activation::encode_proposed_board(
        uint16(field(entries, "threshold")?)?,
        validators
            .iter()
            .map(|validator| match validator {
                CanonicalValue::String(validator) => Some(validator.clone()),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?,
        shares
            .iter()
            .map(|(signer, share)| Some((signer.clone(), uint16(share)?)))
            .collect::<Option<_>>()?,
    )
}

fn control_board_proposal_hash(
    chain_id: U256,
    provider: [u8; 20],
    target_entity_id: [u8; 32],
    board_epoch: u64,
    new_board_hash: [u8; 32],
    authority: crate::BoardProposalAuthority,
    action_nonce: U256,
) -> [u8; 32] {
    let domain: [u8; 32] = Keccak256::digest(b"XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1").into();
    Keccak256::digest(ethabi::encode(&[
        Token::FixedBytes(domain.to_vec()),
        Token::Uint(chain_id),
        Token::Address(provider.into()),
        Token::FixedBytes(target_entity_id.to_vec()),
        Token::Uint(U256::from(board_epoch)),
        Token::FixedBytes(new_board_hash.to_vec()),
        Token::Uint(U256::from(authority as u8)),
        Token::Uint(action_nonce),
    ]))
    .into()
}

fn apply_control_board_proposal(
    state: &EntityStateSlice,
    authority: &EntityFrameAuthority,
    tx: ControlBoardProposal,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<LocalEntityControlResult, EntityKernelError> {
    let registry = state.certified_board_state.as_ref().ok_or_else(|| {
        invalid(
            "entityRegistryProposeControlBoard",
            "CONTROL_BOARD_REGISTRY_MISSING",
        )
    })?;
    let shareholder = fixed_hex::<32>(
        &state.entity_id,
        "entityRegistryProposeControlBoard",
        "entityId",
    )?;
    let by_board = tx.authority == crate::BoardProposalAuthority::Board;
    if by_board && tx.target_entity_id != shareholder {
        return Err(invalid(
            "entityRegistryProposeControlBoard",
            "CONTROL_BOARD_PROPOSAL_BOARD_TARGET_MISMATCH",
        ));
    }
    if by_board && !tx.supporter_votes.is_empty() {
        return Err(invalid(
            "entityRegistryProposeControlBoard",
            "CONTROL_BOARD_PROPOSAL_BOARD_SUPPORTERS_FORBIDDEN",
        ));
    }
    let target = registry.resolve(&tx.target_entity_id).ok_or_else(|| {
        invalid(
            "entityRegistryProposeControlBoard",
            "CONTROL_BOARD_PROPOSAL_TARGET_AUTHORITY_MISSING",
        )
    })?;
    let chain_id = jurisdiction_chain_id(authority)?;
    let provider = fixed_hex::<20>(
        &jurisdiction_text(authority, "entityRegistryAddress")?,
        "entityRegistryProposeControlBoard",
        "entityRegistryAddress",
    )?;
    let new_board_hash = crate::command::board_hash(&tx.encoded_board);
    let proposal_hash = control_board_proposal_hash(
        chain_id,
        provider,
        tx.target_entity_id,
        target.board_epoch,
        new_board_hash,
        tx.authority,
        tx.action_nonce,
    );
    let mut seen = std::collections::BTreeSet::new();
    let mut votes = Vec::with_capacity(tx.supporter_votes.len() + 1);
    for supporter in tx.supporter_votes {
        if supporter.entity_id == shareholder || !seen.insert(supporter.entity_id) {
            return Err(invalid(
                "entityRegistryProposeControlBoard",
                "CONTROL_BOARD_PROPOSAL_SUPPORTER_DUPLICATE",
            ));
        }
        let record = registry.resolve(&supporter.entity_id).ok_or_else(|| {
            invalid(
                "entityRegistryProposeControlBoard",
                "CONTROL_BOARD_PROPOSAL_SUPPORTER_AUTHORITY_MISSING",
            )
        })?;
        let validates_board = |entity_id: &[u8; 32], board_hash: &[u8; 32], _: usize| {
            entity_id == &supporter.entity_id && board_hash == &record.board_hash
        };
        xln_rscore_hanko::verify_canonical_hanko(
            &supporter.hanko_signature,
            &proposal_hash,
            Some(&supporter.entity_id),
            Some(&validates_board),
        )
        .map_err(|error| {
            invalid(
                "entityRegistryProposeControlBoard",
                format!("CONTROL_BOARD_PROPOSAL_SUPPORTER_HANKO_INVALID:{error}"),
            )
        })?;
        votes.push(crate::ControlBoardSupporterVote {
            entity_id: supporter.entity_id,
            hanko_signature: Some(supporter.hanko_signature),
        });
    }
    votes.push(crate::ControlBoardSupporterVote {
        entity_id: shareholder,
        hanko_signature: None,
    });
    votes.sort_unstable_by_key(|vote| vote.entity_id);
    let signer_id = authority.leader_state.active_validator_id.clone();
    if signer_id.is_empty() {
        return Err(invalid(
            "entityRegistryProposeControlBoard",
            "CONTROL_BOARD_PROPOSAL_SUBMITTER_MISSING",
        ));
    }
    events.push(EntityFrameEvent::Status {
        message: if by_board {
            format!(
                "🗳️ BOARD rotation → {}",
                &encode_hex_prefixed(&new_board_hash)[..10]
            )
        } else {
            format!(
                "🗳️ CONTROL vote {} → {}",
                &state.entity_id[state.entity_id.len().saturating_sub(4)..],
                &encode_hex_prefixed(&tx.target_entity_id)[62..]
            )
        },
    });
    let jurisdiction_name = jurisdiction_text(authority, "name")?;
    Ok(LocalEntityControlResult {
        j_outputs: vec![EntityJOutput::GovernanceIntent {
            jurisdiction_name,
            intent: crate::EntityRegistryGovernanceIntent::ProposeControlBoard {
                shareholder_entity_id: shareholder,
                target_entity_id: tx.target_entity_id,
                authority: tx.authority,
                encoded_board: tx.encoded_board,
                target_board_epoch: target.board_epoch,
                action_nonce: tx.action_nonce,
                proposal_hash,
                supporter_votes: votes,
                signer_id,
                timestamp: state.timestamp,
            },
        }],
        hashes_to_sign: vec![HashToSign {
            hash: encode_hex_prefixed(&proposal_hash),
            kind: HashType::EntityRegistryAction,
            context: format!(
                "{}:{}:nonce:{}",
                if by_board { "board" } else { "controlBoard" },
                &encode_hex_prefixed(&tx.target_entity_id)[62..],
                tx.action_nonce
            ),
        }],
        ..LocalEntityControlResult::default()
    })
}

fn apply_activate_board(
    state: &EntityStateSlice,
    authority: &EntityFrameAuthority,
    target_entity_id: [u8; 32],
    events: &mut Vec<EntityFrameEvent>,
) -> Result<LocalEntityControlResult, EntityKernelError> {
    let registry = state.certified_board_state.as_ref().ok_or_else(|| {
        invalid(
            "entityRegistryActivateBoard",
            "CONTROL_BOARD_REGISTRY_MISSING",
        )
    })?;
    if registry.resolve(&target_entity_id).is_none() {
        return Err(invalid(
            "entityRegistryActivateBoard",
            "CONTROL_BOARD_ACTIVATION_TARGET_MISSING",
        ));
    }
    let signer_id = authority.leader_state.active_validator_id.clone();
    if signer_id.is_empty() {
        return Err(invalid(
            "entityRegistryActivateBoard",
            "CONTROL_BOARD_ACTIVATION_SUBMITTER_MISSING",
        ));
    }
    events.push(EntityFrameEvent::Status {
        message: format!(
            "🔐 Activate board {}",
            &encode_hex_prefixed(&target_entity_id)[62..]
        ),
    });
    Ok(LocalEntityControlResult {
        j_outputs: vec![EntityJOutput::GovernanceIntent {
            jurisdiction_name: jurisdiction_text(authority, "name")?,
            intent: crate::EntityRegistryGovernanceIntent::ActivateBoard {
                entity_id: fixed_hex(&state.entity_id, "entityRegistryActivateBoard", "entityId")?,
                target_entity_id,
                signer_id,
                timestamp: state.timestamp,
            },
        }],
        ..LocalEntityControlResult::default()
    })
}

/// A deposit that the reserve covers. The contract limits are read last, when it enters the draft.
pub(crate) struct CollateralDraft {
    batch: JBatch,
    receiving_entity: [u8; 32],
    counterparty: [u8; 32],
    token_id: U256,
}

impl CollateralDraft {
    fn new(
        state: &EntityStateSlice,
        receiving_entity: [u8; 32],
        counterparty: [u8; 32],
        token_id: u64,
        amount: U256,
    ) -> Result<(Self, Option<DraftBatchReserveIssue>), EntityKernelError> {
        if receiving_entity == counterparty {
            return Err(EntityKernelError::rejected(
                "r2c",
                "ACCOUNT_PARTIES_INVALID",
            ));
        }
        let mut batch = draft_batch_with_candidate(state, token_id, amount, "r2c")?;
        let token_id = U256::from(token_id);
        let pair = EntityAmount {
            entity: counterparty,
            amount,
        };
        let operations = &mut batch.reserve_to_collateral;
        let known = operations
            .iter()
            .position(|op| op.receiving_entity == receiving_entity && op.token_id == token_id);
        let index = known.unwrap_or(operations.len());
        if known.is_none() {
            operations.push(ReserveToCollateral {
                token_id,
                receiving_entity,
                pairs: vec![pair],
            });
        } else {
            let pairs = &mut operations[index].pairs;
            match pairs.iter_mut().find(|pair| pair.entity == counterparty) {
                Some(known) => {
                    known.amount = known
                        .amount
                        .checked_add(amount)
                        .ok_or_else(|| EntityKernelError::rejected("r2c", "AMOUNT_OVERFLOW"))?;
                }
                None => pairs.push(pair),
            }
        }
        let kind = DraftBatchReserveOpType::ReserveToCollateral;
        let issue = draft_reserve_issue(state, &batch, kind, index, "r2c")?;
        let draft = Self {
            batch,
            receiving_entity,
            counterparty,
            token_id,
        };
        Ok((draft, issue))
    }

    /// TS `handleR2C` up to the quote: fields, reserve, then the Account of a local deposit.
    pub(crate) fn admit(
        state: &EntityStateSlice,
        accounts: &recovery::AccountViews,
        receiving_entity: [u8; 32],
        counterparty: [u8; 32],
        token_id: u64,
        amount: U256,
    ) -> Result<Self, EntityKernelError> {
        let (draft, issue) = Self::new(state, receiving_entity, counterparty, token_id, amount)?;
        if let Some(issue) = issue {
            return Err(EntityKernelError::rejected("r2c", issue.to_string()));
        }
        if encode_hex_prefixed(&receiving_entity) == state.entity_id {
            require_funded_account(
                state,
                accounts,
                &encode_hex_prefixed(&counterparty),
                token_id,
            )?;
        }
        Ok(draft)
    }

    pub(crate) fn queue(self, state: &mut EntityStateSlice) -> Result<(), EntityKernelError> {
        let lane = state.j_batch_state.get_or_insert_with(JBatchState::default);
        let known =
            lane.batch.reserve_to_collateral.iter().any(|op| {
                op.receiving_entity == self.receiving_entity && op.token_id == self.token_id
            });
        if !known {
            require_room(&lane.batch, "r2c")?;
        }
        if !crate::j_batch::has_reserve_to_collateral_room(
            &lane.batch,
            self.receiving_entity,
            self.counterparty,
            self.token_id,
        ) {
            return Err(invalid("r2c", "J_BATCH_LIMIT_EXCEEDED:pairs"));
        }
        lane.batch = self.batch;
        lane.note_draft_work();
        Ok(())
    }
}

/// TS `validateLocalR2CAccount`: collateral enters an active Account whose signed state holds the token.
fn require_funded_account(
    state: &EntityStateSlice,
    accounts: &recovery::AccountViews,
    counterparty: &str,
    token_id: u64,
) -> Result<(), EntityKernelError> {
    let tail = &counterparty[62..];
    let refuse = |reason: String| {
        Err(EntityKernelError::rejected(
            "r2c",
            format!("❌ Cannot deposit collateral: {reason}"),
        ))
    };
    if !state.known_accounts.contains(counterparty) {
        return refuse(format!("no account with {tail}"));
    }
    let view = accounts.get(counterparty);
    let (view, account) = view
        .and_then(|view| Some((view, view.dispute.as_ref()?)))
        .ok_or_else(|| invalid("r2c", "ACCOUNT_VIEW_MISSING"))?;
    if account.status != "active" {
        return refuse(format!("account with {tail} is {}", account.status));
    }
    if account.current_height == 0 {
        return refuse(format!(
            "wait for counterparty {tail} to sign account before funding"
        ));
    }
    let mut signed = view.delta_token_ids.iter();
    if !signed.any(|token| u64::from(token.get()) == token_id) {
        return refuse(format!(
            "token {token_id} is not in signed account deltas with {tail}"
        ));
    }
    Ok(())
}

/// Returns false and leaves the draft alone when the reserve does not cover it together with this deposit.
pub(crate) fn try_queue_reserve_to_collateral(
    state: &mut EntityStateSlice,
    receiving_entity: [u8; 32],
    counterparty: [u8; 32],
    token_id: u64,
    amount: U256,
) -> Result<bool, EntityKernelError> {
    let draft = match CollateralDraft::new(state, receiving_entity, counterparty, token_id, amount)
    {
        Ok((draft, None)) => draft,
        // Nobody sent this deposit, so a sum past one uint256 is only a request that waits.
        Ok(_) | Err(EntityKernelError::RejectedEntityTx { .. }) => return Ok(false),
        Err(error) => return Err(error),
    };
    draft.queue(state)?;
    Ok(true)
}

fn require_room(batch: &JBatch, kind: &'static str) -> Result<(), EntityKernelError> {
    if crate::j_batch::ordinary_batch_is_full(batch) {
        return Err(invalid(kind, "J_BATCH_LIMIT_EXCEEDED:total_ops:51/50"));
    }
    Ok(())
}

fn apply_e2r(
    state: &mut EntityStateSlice,
    tx: E2r,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<(), EntityKernelError> {
    // The Depository moves one NFT as exactly 1, in both directions.
    if tx.token_type == TOKEN_TYPE_ERC721 && tx.amount != U256::from(1_u8) {
        return Err(EntityKernelError::rejected("e2r", "ERC721_AMOUNT_NOT_ONE"));
    }
    let entity = match tx.target_entity {
        Some(target) => target,
        None => fixed_hex::<32>(&state.entity_id, "e2r", "entityId")?,
    };
    let batch = state.j_batch_state.get_or_insert_with(JBatchState::default);
    require_room(&batch.batch, "e2r")?;
    batch
        .batch
        .external_token_to_reserve
        .push(ExternalTokenToReserve {
            entity,
            contract_address: tx.contract_address,
            external_token_id: tx.external_token_id,
            token_type: tx.token_type,
            internal_token_id: tx.internal_token_id,
            amount: tx.amount,
        });
    batch.note_draft_work();
    let amount = batch
        .batch
        .external_token_to_reserve
        .last()
        .expect("just appended")
        .amount;
    events.push(EntityFrameEvent::Status {
        message: format!(
            "📦 Queued E→R: {amount} via {}... (use j_broadcast to commit)",
            &tx.contract_text[..10]
        ),
    });
    Ok(())
}

pub(crate) fn batch_empty(batch: &JBatch) -> bool {
    crate::j_batch::batch_is_empty(batch)
}

/// Move every op after the first `keep` to the front of `rest`.
fn park_newest<T>(selected: &mut Vec<T>, rest: &mut Vec<T>, keep: usize) {
    let parked = selected.split_off(keep.min(selected.len()));
    rest.splice(0..0, parked);
}

/// Exact TS `cutToContractLimits`: the newest ops wait for the next batch. A
/// refusal here or at queueing time would stop the Hub whenever peers open many
/// disputes at once.
fn cut_to_contract_limits(
    selected: &mut JBatch,
    rest: &mut JBatch,
) -> Result<(), crate::j_batch::JSubmitError> {
    use crate::j_batch::{
        MAX_BATCH_OPS, MAX_COUNTER_DISPUTES, MAX_DISPUTE_STARTS, MAX_HASH_LADDER_REGISTRATIONS,
        MAX_SECRET_REVEALS, batch_op_count, encoded_batch_too_large,
    };
    macro_rules! park {
        ($field:ident, $keep:expr) => {{
            let keep = $keep;
            park_newest(&mut selected.$field, &mut rest.$field, keep);
        }};
    }
    park!(dispute_starts, MAX_DISPUTE_STARTS);
    park!(counter_disputes, MAX_COUNTER_DISPUTES);
    park!(hash_ladder_registrations, MAX_HASH_LADDER_REGISTRATIONS);
    let others = batch_op_count(selected) - selected.reveal_secrets.len();
    park!(
        reveal_secrets,
        MAX_SECRET_REVEALS.min(MAX_BATCH_OPS - others)
    );
    while batch_op_count(selected) > 1 && encoded_batch_too_large(selected)? {
        if !selected.dispute_finalizations.is_empty() {
            park!(
                dispute_finalizations,
                selected.dispute_finalizations.len() - 1
            );
        } else if !selected.dispute_starts.is_empty() {
            park!(dispute_starts, selected.dispute_starts.len() - 1);
        } else if !selected.counter_disputes.is_empty() {
            park!(counter_disputes, selected.counter_disputes.len() - 1);
        } else {
            break;
        }
    }
    Ok(())
}

/// Exact TS `cutOrdinaryToContractLimits`: moves that came back to a full draft can exceed one contract batch. After the
/// first one that does not fit all others wait too, so that money comes in before it is spent.
fn cut_ordinary_to_contract_limits(selected: &mut JBatch, rest: &mut JBatch) {
    use crate::j_batch::{MAX_BATCH_OPS, MAX_R2C_PAIRS_TOTAL, MAX_SETTLEMENTS};
    let mut pairs = 0;
    let deposits = selected.reserve_to_collateral.iter();
    let deposits = deposits
        .take_while(|op| {
            pairs += op.pairs.len();
            pairs <= MAX_R2C_PAIRS_TOTAL
        })
        .count();
    let mut room = MAX_BATCH_OPS;
    macro_rules! park {
        ($field:ident, $most:expr) => {{
            let count = selected.$field.len();
            let keep = room.min($most);
            park_newest(&mut selected.$field, &mut rest.$field, keep);
            room = if keep < count { 0 } else { room - count };
        }};
    }
    park!(external_token_to_reserve, MAX_BATCH_OPS);
    park!(reserve_to_reserve, MAX_BATCH_OPS);
    park!(collateral_to_reserve, MAX_BATCH_OPS);
    park!(settlements, MAX_SETTLEMENTS);
    park!(reserve_to_collateral, deposits);
    park_newest(
        &mut selected.reserve_to_external_token,
        &mut rest.reserve_to_external_token,
        room,
    );
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BatchClass {
    Deadline,
    Dispute,
    Ordinary,
}

/// The batch to send now and the queue that stays behind.
#[derive(Debug)]
pub(crate) struct NextBroadcast {
    pub(crate) class: BatchClass,
    pub(crate) selected: JBatch,
    pub(crate) draft: JBatch,
    pub(crate) recovery_batches: Vec<JBatch>,
}

/// Exact TS `nextBroadcast`. One processBatch is atomic, so an operation that can revert delays
/// everything beside it until the batch is withdrawn. `Deadline`: answers, reveals and
/// registrations, which no peer can make revert before their deadline. `Dispute`: starts and one
/// exit, which revert when the peer opened or closed the dispute first. `Ordinary`: the rest.
/// They never share a batch. Deadline work leaves first, and the other two take turns.
///
/// An `automatic` send is one that nobody signed. It takes only dispute work and ordinary batches that
/// were signed before, so an unsigned move in the draft neither leaves nor holds a dispute step.
pub(crate) fn next_broadcast(
    state: &JBatchState,
    now_sec: u64,
    automatic: bool,
) -> Result<Option<NextBroadcast>, crate::j_batch::JSubmitError> {
    let turns = if state.ordinary_next {
        [BatchClass::Ordinary, BatchClass::Dispute]
    } else {
        [BatchClass::Dispute, BatchClass::Ordinary]
    };
    let mut unsigned = state.batch.clone();
    let mut queue = state.recovery_batches.clone();
    if !automatic {
        // The signature covers the ordinary operations of this moment. One added later stays unsigned.
        let signed = JBatch {
            external_token_to_reserve: std::mem::take(&mut unsigned.external_token_to_reserve),
            reserve_to_reserve: std::mem::take(&mut unsigned.reserve_to_reserve),
            reserve_to_collateral: std::mem::take(&mut unsigned.reserve_to_collateral),
            collateral_to_reserve: std::mem::take(&mut unsigned.collateral_to_reserve),
            settlements: std::mem::take(&mut unsigned.settlements),
            reserve_to_external_token: std::mem::take(&mut unsigned.reserve_to_external_token),
            ..JBatch::default()
        };
        if !batch_empty(&signed) {
            queue.push(signed);
        }
    }
    for class in [BatchClass::Deadline, turns[0], turns[1]] {
        let mut draft = unsigned.clone();
        let mut recovery_batches = queue.clone();
        let mut selected = match class {
            BatchClass::Deadline => JBatch {
                counter_disputes: std::mem::take(&mut draft.counter_disputes),
                hash_ladder_registrations: std::mem::take(&mut draft.hash_ladder_registrations),
                reveal_secrets: std::mem::take(&mut draft.reveal_secrets),
                ..JBatch::default()
            },
            BatchClass::Dispute => {
                // A finalization executes adversarial transformer evidence and can use about 8M
                // gas, so each batch takes the first one that is due. One that is not due stays
                // behind: in flight before T it would block every reveal.
                let exits = &mut draft.dispute_finalizations;
                let due = exits.iter().position(|proof| {
                    proof
                        .submit_not_before_timestamp
                        .is_none_or(|at| at <= now_sec)
                });
                JBatch {
                    dispute_finalizations: due.map(|at| exits.remove(at)).into_iter().collect(),
                    dispute_starts: std::mem::take(&mut draft.dispute_starts),
                    ..JBatch::default()
                }
            }
            BatchClass::Ordinary if recovery_batches.is_empty() => continue,
            BatchClass::Ordinary => {
                let mut first = recovery_batches.remove(0);
                let mut rest = JBatch::default();
                cut_ordinary_to_contract_limits(&mut first, &mut rest);
                if !batch_empty(&rest) {
                    recovery_batches.insert(0, rest);
                }
                first
            }
        };
        if batch_empty(&selected) {
            continue;
        }
        if class != BatchClass::Ordinary {
            cut_to_contract_limits(&mut selected, &mut draft)?;
        }
        return Ok(Some(NextBroadcast {
            class,
            selected,
            draft,
            recovery_batches,
        }));
    }
    Ok(None)
}

/// Work that needs no signature of the person: dispute steps, and `recovery_batches`, already signed.
pub(crate) fn has_automatic_work(state: &JBatchState) -> bool {
    let draft = &state.batch;
    !state.recovery_batches.is_empty()
        || !draft.dispute_starts.is_empty()
        || !draft.counter_disputes.is_empty()
        || !draft.dispute_finalizations.is_empty()
        || !draft.reveal_secrets.is_empty()
        || !draft.hash_ladder_registrations.is_empty()
}

/// Whatever waits, signed or not.
pub(crate) fn has_queued_batch_work(state: &JBatchState) -> bool {
    !batch_empty(&state.batch)
        || state
            .recovery_batches
            .iter()
            .any(|batch| !batch_empty(batch))
}

fn draft_batch_with_candidate(
    state: &EntityStateSlice,
    token_id: u64,
    amount: U256,
    kind: &'static str,
) -> Result<JBatch, EntityKernelError> {
    if token_id == 0 || token_id > u64::from(u16::MAX) || amount.is_zero() {
        return Err(EntityKernelError::rejected(kind, "TOKEN_OR_AMOUNT_INVALID"));
    }
    Ok(state
        .j_batch_state
        .as_ref()
        .map(|state| state.batch.clone())
        .unwrap_or_default())
}

/// TS `getReserveCandidateIssue`: the shortage of the new operation, else the first one that it causes.
fn draft_reserve_issue(
    state: &EntityStateSlice,
    batch: &JBatch,
    op_type: DraftBatchReserveOpType,
    op_index: usize,
    kind: &'static str,
) -> Result<Option<DraftBatchReserveIssue>, EntityKernelError> {
    let entity_id = fixed_hex(&state.entity_id, kind, "entityId")?;
    let mut batch = batch.clone();
    let mut op_index = op_index;
    // Batches that were signed and wait to leave spend the same reserve first.
    let lane = state.j_batch_state.iter();
    for signed in lane.flat_map(|lane| lane.recovery_batches.iter().rev()) {
        op_index += match op_type {
            DraftBatchReserveOpType::ReserveToReserve => signed.reserve_to_reserve.len(),
            DraftBatchReserveOpType::ReserveToCollateral => signed.reserve_to_collateral.len(),
            DraftBatchReserveOpType::ReserveToExternalToken => {
                signed.reserve_to_external_token.len()
            }
            DraftBatchReserveOpType::Settlement => signed.settlements.len(),
        };
        macro_rules! prepend {
            ($($family:ident),+) => {$(
                batch.$family.splice(0..0, signed.$family.iter().cloned());
            )+};
        }
        prepend!(
            reserve_to_reserve,
            reserve_to_collateral,
            collateral_to_reserve,
            settlements,
            reserve_to_external_token,
            external_token_to_reserve
        );
    }
    let mut issues = crate::j_batch::simulate_draft_batch_reserve_availability(
        entity_id,
        &state.reserves,
        &batch,
        state.out_debts_by_token.as_ref(),
    )?
    .issues;
    let own = issues
        .iter()
        .position(|issue| issue.op_type == op_type && issue.op_index == op_index);
    Ok((!issues.is_empty()).then(|| issues.swap_remove(own.unwrap_or(0))))
}

/// The Depository pays an R2E to an address: a nonzero id with twelve leading zero bytes.
pub(crate) fn is_external_recipient(receiving_entity: &[u8; 32]) -> bool {
    receiving_entity[..12] == [0; 12] && *receiving_entity != [0; 32]
}

/// Reserve first, then the contract limits, as TypeScript reads them.
fn queue_reserve_spend(
    state: &mut EntityStateSlice,
    batch: JBatch,
    op_type: DraftBatchReserveOpType,
    op_index: usize,
    kind: &'static str,
) -> Result<(), EntityKernelError> {
    if let Some(issue) = draft_reserve_issue(state, &batch, op_type, op_index, kind)? {
        return Err(EntityKernelError::rejected(kind, issue.to_string()));
    }
    let lane = state.j_batch_state.get_or_insert_with(JBatchState::default);
    require_room(&lane.batch, kind)?;
    lane.batch = batch;
    lane.note_draft_work();
    Ok(())
}

fn depository_hash(
    chain_id: u64,
    address: [u8; 20],
    entity_id: [u8; 32],
    encoded: &[u8],
    nonce: u64,
) -> [u8; 32] {
    let domain: [u8; 32] = Keccak256::digest(b"XLN_DEPOSITORY_HANKO_V1").into();
    let mut chain = [0_u8; 32];
    U256::from(chain_id).to_big_endian(&mut chain);
    let mut nonce_word = [0_u8; 32];
    U256::from(nonce).to_big_endian(&mut nonce_word);
    let mut digest = Keccak256::new();
    digest.update(domain);
    digest.update(chain);
    digest.update(address);
    digest.update(entity_id);
    digest.update(encoded);
    digest.update(nonce_word);
    digest.finalize().into()
}

fn prepare_new_broadcast(
    state: &mut EntityStateSlice,
    accounts: &recovery::AccountViews,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<recovery::Latches, EntityKernelError> {
    // Reject healthy in-flight batches before touching the draft, but defer
    // superseding a refused sentBatch until drop_refused_ops has scrubbed
    // existing draft and recovery batches (requireObservedOnChain = false).
    if state
        .j_batch_state
        .as_ref()
        .is_some_and(|j| j.sent_batch.is_some())
        && !crate::j_batch::has_refused_sent_batch(state, accounts)?
    {
        return Err(EntityKernelError::rejected(
            "j_broadcast",
            "SENT_BATCH_PENDING",
        ));
    }
    let latches = crate::j_batch::drop_refused_ops(state, accounts, events)?;
    if state
        .j_batch_state
        .as_ref()
        .is_some_and(|j| j.sent_batch.is_some())
    {
        return Err(EntityKernelError::rejected(
            "j_broadcast",
            "SENT_BATCH_PENDING",
        ));
    }
    Ok(latches)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Send {
    Explicit,
    Automatic,
    Again,
}

fn broadcast(
    state: &mut EntityStateSlice,
    mut fees: Option<JBatchFeeOverrides>,
    send: Send,
    authority: &EntityFrameAuthority,
    events: &mut Vec<EntityFrameEvent>,
    accounts: &recovery::AccountViews,
) -> Result<LocalEntityControlResult, EntityKernelError> {
    let owner = state.entity_id.clone();
    let timestamp = state.timestamp;
    let mut result = LocalEntityControlResult::default();
    let rebroadcast = send == Send::Again;
    let bump = fees.as_ref().and_then(|fees| fees.gas_bump_bps);
    if send == Send::Automatic
        && let Some(lane) = state.j_batch_state.as_mut()
        && lane.sent_batch.is_some()
    {
        // Nobody waits for an answer to this request, and the end of the batch in flight sends the same work.
        lane.auto_broadcast_draft |= has_automatic_work(lane);
        if !crate::j_batch::has_refused_sent_batch(state, accounts)? {
            return Ok(result);
        }
    }
    if !rebroadcast {
        result.envelope_mutations = prepare_new_broadcast(state, accounts, events)?;
    }
    if !rebroadcast
        && state
            .j_batch_state
            .as_ref()
            .is_none_or(|batch| !has_queued_batch_work(batch))
    {
        events.push(EntityFrameEvent::Status {
            message: "ℹ️ j_broadcast skipped: jBatch is empty".into(),
        });
        return Ok(result);
    }
    let jurisdiction_name = authority_jurisdiction_text(authority, "j_broadcast", "name")?;
    let chain_id = authority_jurisdiction_chain_id(authority, "j_broadcast")?;
    if chain_id > U256::from(u64::MAX) {
        return Err(invalid("j_broadcast", "CHAIN_ID_INVALID"));
    }
    let chain_id = chain_id.low_u64();
    let depository = fixed_hex::<20>(
        &authority_jurisdiction_text(authority, "j_broadcast", "depositoryAddress")?,
        "j_broadcast",
        "depositoryAddress",
    )?;
    let batch_state = state
        .j_batch_state
        .as_ref()
        .ok_or_else(|| invalid("j_broadcast", "J_BATCH_MISSING"))?;
    let (batch, waiting, nonce, class) = if rebroadcast {
        let sent = batch_state
            .sent_batch
            .as_ref()
            .ok_or_else(|| invalid("j_rebroadcast", "SENT_BATCH_MISSING"))?;
        if sent.terminal_failure.is_some() {
            return Err(invalid("j_rebroadcast", "TERMINAL_FAILURE"));
        }
        (
            sent.batch.clone(),
            None,
            sent.entity_nonce,
            BatchClass::Ordinary,
        )
    } else {
        let Some(next) =
            next_broadcast(batch_state, state.timestamp / 1000, send == Send::Automatic)
                .map_err(|error| invalid("j_broadcast", error.to_string()))?
        else {
            return Ok(result);
        };
        (
            next.selected,
            Some((next.draft, next.recovery_batches)),
            batch_state
                .entity_nonce
                .unwrap_or(0)
                .checked_add(1)
                .ok_or_else(|| invalid("j_broadcast", "NONCE_OVERFLOW"))?,
            next.class,
        )
    };
    let batch_state = state.j_batch_state.as_mut().expect("validated batch");
    if batch_empty(&batch) {
        batch_state.sent_batch = None;
        batch_state.status = if batch_empty(&batch_state.batch) {
            JBatchStatus::Empty
        } else {
            JBatchStatus::Accumulating
        };
        events.push(EntityFrameEvent::Status {
            message: format!("🧹 j_rebroadcast cleared empty stale sentBatch nonce={nonce}"),
        });
        return Ok(LocalEntityControlResult::default());
    }
    let encoded =
        crate::encode_j_batch(&batch).map_err(|error| invalid("j_broadcast", error.to_string()))?;
    let owner_word = fixed_hex::<32>(&owner, "j_broadcast", "entityId")?;
    let hash = depository_hash(chain_id, depository, owner_word, &encoded, nonce);
    let generation = batch_state
        .broadcast_count
        .checked_add(1)
        .ok_or_else(|| invalid("j_broadcast", "GENERATION_OVERFLOW"))?;
    let op_count = crate::j_batch::batch_op_count(&batch);
    if rebroadcast {
        let sent = batch_state
            .sent_batch
            .as_mut()
            .expect("validated sent batch");
        sent.batch = batch;
        sent.batch_hash = hash;
        sent.encoded_batch = encoded;
        // Without a new approval the price that the person signed stays. An earlier raise is not repeated.
        match &fees {
            Some(_) => sent.fee_overrides.clone_from(&fees),
            None => {
                let approved = |fees: &&JBatchFeeOverrides| fees.max_fee_per_gas_wei.is_some();
                fees = sent.fee_overrides.as_ref().filter(approved).cloned();
            }
        }
    } else {
        batch_state.sent_batch = Some(SentJBatch {
            batch,
            batch_hash: hash,
            encoded_batch: encoded,
            entity_nonce: nonce,
            first_submitted_at: timestamp,
            last_submitted_at: 0,
            submit_attempts: 0,
            fee_overrides: fees.clone(),
            transaction_hash: None,
            last_failure: None,
            terminal_failure: None,
        });
        (batch_state.batch, batch_state.recovery_batches) = waiting.expect("selected batch");
        batch_state.auto_broadcast_draft = has_automatic_work(batch_state);
        match class {
            BatchClass::Deadline => {}
            BatchClass::Dispute => batch_state.ordinary_next = true,
            BatchClass::Ordinary => batch_state.ordinary_next = false,
        }
    }
    batch_state.last_broadcast = timestamp;
    batch_state.broadcast_count = generation;
    batch_state.status = JBatchStatus::Sent;
    if rebroadcast {
        let bump = bump.map_or_else(String::new, |bps| format!(" bump={bps}bps"));
        events.push(EntityFrameEvent::Status {
            message: format!("📤 Rebroadcast intent queued nonce={nonce}{bump}"),
        });
    } else {
        events.push(EntityFrameEvent::Status {
            message: format!("📤 Batch ({op_count} ops) → hashesToSign [nonce={nonce}]"),
        });
        if class != BatchClass::Ordinary {
            events.push(EntityFrameEvent::Status {
                message: "⚖️ Dispute operations broadcast before ordinary queued operations".into(),
            });
        }
    }
    Ok(LocalEntityControlResult {
        j_outputs: vec![EntityJOutput::BatchIntent {
            jurisdiction_name,
            batch_hash: hash,
            entity_nonce: nonce,
            batch_generation: generation,
            fee_overrides: fees,
        }],
        hashes_to_sign: vec![HashToSign {
            hash: encode_hex_prefixed(&hash),
            kind: HashType::JBatch,
            context: format!(
                "jBatch:{}:nonce:{nonce}{}",
                &owner[owner.len().saturating_sub(4)..],
                if rebroadcast { ":rebroadcast" } else { "" }
            ),
        }],
        ..result
    })
}

fn governance_authority(
    authority: &EntityFrameAuthority,
) -> Result<EntityFrameAuthority, EntityKernelError> {
    authority
        .validate_and_normalize()
        .map_err(|error| invalid("proposal", error.to_string()))
}

fn execute_proposal(
    proposal: &EntityProposal,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Vec<LocalEntityTx>, EntityKernelError> {
    if let Some(message) = crate::proposal::collective_message(&proposal.action)? {
        events.push(EntityFrameEvent::Status {
            message: format!("[COLLECTIVE] {message}"),
        });
        return Ok(Vec::new());
    }
    crate::proposal::decode_approved_entity_txs(&proposal.action)
}

fn apply_propose(
    state: &mut EntityStateSlice,
    tx: EntityPropose,
    authority: &EntityFrameAuthority,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Vec<LocalEntityTx>, EntityKernelError> {
    let authority = governance_authority(authority)?;
    let proposer = trim_ecmascript(&tx.proposer).to_ascii_lowercase();
    let proposer_power = authority
        .config
        .shares
        .get(&proposer)
        .copied()
        .ok_or_else(|| {
            invalid(
                "proposal",
                format!("ENTITY_PROPOSAL_PROPOSER_UNKNOWN:{proposer}"),
            )
        })?;
    if state.proposals.len() >= 100 {
        return Err(invalid(
            "proposal",
            format!(
                "ENTITY_PROPOSAL_PENDING_LIMIT_EXCEEDED:{}:100",
                state.proposals.len()
            ),
        ));
    }
    if let Some(existing) = state
        .proposals
        .values()
        .find(|proposal| proposal.proposer == proposer)
    {
        return Err(invalid(
            "proposal",
            format!(
                "ENTITY_PROPOSAL_PROPOSER_PENDING_LIMIT:{proposer}:{}",
                existing.id
            ),
        ));
    }
    let action_hash = crate::hash_entity_proposal_action(&tx.action)?;
    let id = crate::generate_entity_proposal_id(
        &action_hash,
        &proposer,
        &tx.board_hash,
        tx.board_epoch,
        &tx.command_nonce,
    )?;
    if state.proposals.contains_key(&id) {
        return Err(invalid(
            "proposal",
            format!("ENTITY_PROPOSAL_DUPLICATE:{id}"),
        ));
    }
    let proposal = EntityProposal {
        id: id.clone(),
        proposer: proposer.clone(),
        board_hash: tx.board_hash,
        board_epoch: tx.board_epoch,
        action: tx.action,
        action_hash,
        votes: std::collections::BTreeMap::from([(
            proposer,
            EntityProposalVote {
                choice: crate::EntityVoteChoice::Yes,
                comment: None,
            },
        )]),
        created: state.timestamp,
    };
    if proposer_power >= authority.config.threshold {
        execute_proposal(&proposal, events)
    } else {
        state.proposals.insert(id, proposal);
        Ok(Vec::new())
    }
}

fn apply_vote(
    state: &mut EntityStateSlice,
    tx: EntityVote,
    authority: &EntityFrameAuthority,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<Vec<LocalEntityTx>, EntityKernelError> {
    let authority = governance_authority(authority)?;
    let voter = trim_ecmascript(&tx.voter).to_ascii_lowercase();
    if !authority.config.shares.contains_key(&voter) {
        return Err(invalid(
            "vote",
            format!("ENTITY_PROPOSAL_VOTER_UNKNOWN:{voter}"),
        ));
    }
    let proposal = state
        .proposals
        .get(&tx.proposal_id)
        .cloned()
        .ok_or_else(|| {
            invalid(
                "vote",
                format!("ENTITY_PROPOSAL_VOTE_TARGET_MISSING:{}", tx.proposal_id),
            )
        })?;
    if proposal.board_hash != tx.board_hash {
        return Err(invalid(
            "vote",
            format!(
                "ENTITY_PROPOSAL_BOARD_MISMATCH:{}:{}:{}",
                tx.proposal_id, proposal.board_hash, tx.board_hash
            ),
        ));
    }
    if proposal.board_epoch != tx.board_epoch {
        return Err(invalid(
            "vote",
            format!(
                "ENTITY_PROPOSAL_EPOCH_MISMATCH:{}:{}:{}",
                tx.proposal_id, proposal.board_epoch, tx.board_epoch
            ),
        ));
    }
    if proposal.votes.contains_key(&voter) {
        return Err(invalid(
            "vote",
            format!("ENTITY_PROPOSAL_DUPLICATE_VOTE:{}:{voter}", tx.proposal_id),
        ));
    }
    let mut updated = proposal;
    updated.votes.insert(
        voter,
        EntityProposalVote {
            choice: tx.choice,
            comment: tx.comment,
        },
    );
    let vote_power = |yes: bool| {
        updated
            .votes
            .iter()
            .filter(|(_, vote)| (vote.choice == crate::EntityVoteChoice::Yes) == yes)
            .map(|(signer, _)| {
                u64::from(
                    *authority
                        .config
                        .shares
                        .get(signer)
                        .expect("validated voter"),
                )
            })
            .sum::<u64>()
    };
    let yes = vote_power(true);
    // Who abstains can no longer say yes, so it counts against the quorum like a no.
    let lost = vote_power(false);
    let total = authority
        .config
        .shares
        .values()
        .map(|value| u64::from(*value))
        .sum::<u64>();
    let threshold = u64::from(authority.config.threshold);
    if yes >= threshold {
        state.proposals.remove(&tx.proposal_id);
        return execute_proposal(&updated, events);
    }
    if lost > total - threshold {
        state.proposals.remove(&tx.proposal_id);
        return Ok(Vec::new());
    }
    state.proposals.insert(tx.proposal_id, updated);
    Ok(Vec::new())
}

fn authority_jurisdiction_value<'a>(
    authority: &'a EntityFrameAuthority,
    operation: &'static str,
    name: &'static str,
) -> Result<&'a CanonicalValue, EntityKernelError> {
    let value = authority
        .config
        .jurisdiction
        .as_ref()
        .ok_or_else(|| invalid(operation, "JURISDICTION_MISSING"))?;
    let fields = object(value, operation, "jurisdiction")?;
    field(fields, name)
        .ok_or_else(|| invalid(operation, format!("JURISDICTION_FIELD_MISSING:{name}")))
}

fn authority_jurisdiction_text(
    authority: &EntityFrameAuthority,
    operation: &'static str,
    name: &'static str,
) -> Result<String, EntityKernelError> {
    match authority_jurisdiction_value(authority, operation, name)? {
        CanonicalValue::String(value) if !value.trim().is_empty() => Ok(value.clone()),
        _ => Err(invalid(
            operation,
            format!("JURISDICTION_FIELD_INVALID:{name}"),
        )),
    }
}

fn authority_jurisdiction_chain_id(
    authority: &EntityFrameAuthority,
    operation: &'static str,
) -> Result<U256, EntityKernelError> {
    let value = authority_jurisdiction_value(authority, operation, "chainId")?;
    let parsed = match value {
        CanonicalValue::Number(value) => U256::from_dec_str(value.as_str())
            .map_err(|_| invalid(operation, "CHAIN_ID_INVALID"))?,
        CanonicalValue::BigInt(value) if value.sign() != Sign::Minus => {
            let (_, bytes) = value.to_bytes_be();
            if bytes.len() > 32 {
                return Err(invalid(operation, "CHAIN_ID_INVALID"));
            }
            U256::from_big_endian(&bytes)
        }
        _ => {
            return Err(invalid(operation, "CHAIN_ID_INVALID"));
        }
    };
    if parsed.is_zero() {
        return Err(invalid(operation, "CHAIN_ID_INVALID"));
    }
    Ok(parsed)
}

fn jurisdiction_text(
    authority: &EntityFrameAuthority,
    name: &'static str,
) -> Result<String, EntityKernelError> {
    authority_jurisdiction_text(authority, "entityRegistryAction", name)
}

fn jurisdiction_chain_id(authority: &EntityFrameAuthority) -> Result<U256, EntityKernelError> {
    authority_jurisdiction_chain_id(authority, "entityRegistryAction")
}

fn entity_number(entity_id: &str) -> Result<U256, EntityKernelError> {
    let bytes = fixed_hex::<32>(entity_id, "entityRegistryAction", "entityId")?;
    let value = U256::from_big_endian(&bytes);
    if value.is_zero() {
        return Err(invalid(
            "entityRegistryAction",
            "ENTITY_REGISTRY_ACTION_ENTITY_NUMBER_INVALID",
        ));
    }
    Ok(value)
}

fn next_provider_intent(
    state: &EntityStateSlice,
    authority: &EntityFrameAuthority,
    board_epoch: u64,
    payload: crate::EntityRegistryActionPayload,
) -> Result<(crate::EntityRegistryActionState, String), EntityKernelError> {
    crate::provider_action::validate_provider_payload(&payload)?;
    let current = state
        .entity_registry_action_state
        .clone()
        .unwrap_or_default();
    if current.pending.is_some() {
        return Err(invalid(
            "entityRegistryAction",
            "ENTITY_REGISTRY_ACTION_PENDING",
        ));
    }
    let action_nonce = current
        .confirmed_nonce
        .checked_add(U256::one())
        .ok_or_else(|| {
            invalid(
                "entityRegistryAction",
                "ENTITY_REGISTRY_ACTION_NONCE_EXHAUSTED",
            )
        })?;
    let generation = current
        .generation
        .checked_add(1)
        .filter(|value| *value <= 9_007_199_254_740_991)
        .ok_or_else(|| {
            invalid(
                "entityRegistryAction",
                "ENTITY_REGISTRY_ACTION_GENERATION_EXHAUSTED",
            )
        })?;
    let provider_text = jurisdiction_text(authority, "entityRegistryAddress")?;
    let provider = fixed_hex(
        &provider_text,
        "entityRegistryAction",
        "entityRegistryAddress",
    )?;
    let _depository = fixed_hex::<20>(
        &jurisdiction_text(authority, "depositoryAddress")?,
        "entityRegistryAction",
        "depositoryAddress",
    )?;
    let mut intent = crate::EntityRegistryActionIntent {
        entity_id: state.entity_id.clone(),
        entity_number: entity_number(&state.entity_id)?,
        chain_id: jurisdiction_chain_id(authority)?,
        entity_registry_address: provider,
        board_epoch: U256::from(board_epoch),
        action_nonce,
        action_hash: [0_u8; 32],
        generation,
        created_at: state.timestamp,
        payload,
    };
    intent.action_hash = crate::hash_entity_registry_action(&intent);
    Ok((
        crate::EntityRegistryActionState {
            confirmed_nonce: current.confirmed_nonce,
            generation,
            pending: Some(intent),
        },
        jurisdiction_text(authority, "name")?,
    ))
}

fn apply_provider_action(
    state: &mut EntityStateSlice,
    authority: &EntityFrameAuthority,
    board_epoch: u64,
    payload: crate::EntityRegistryActionPayload,
    events: &mut Vec<EntityFrameEvent>,
) -> Result<LocalEntityControlResult, EntityKernelError> {
    let entity_id = fixed_hex::<32>(&state.entity_id, "entityRegistryAction", "entityId")?;
    // The intent names the epoch of the certified board record, so there has to be one.
    if state.board_authority(&entity_id).is_none() {
        return Err(invalid(
            "entityRegistryAction",
            format!(
                "ENTITY_REGISTRY_ACTION_BOARD_AUTHORITY_MISSING:{}",
                state.entity_id
            ),
        ));
    }
    let (next, jurisdiction_name) = next_provider_intent(state, authority, board_epoch, payload)?;
    let intent = next
        .pending
        .clone()
        .expect("new provider action is pending");
    let signer_id = authority.leader_state.active_validator_id.clone();
    if signer_id.is_empty() {
        return Err(invalid(
            "entityRegistryAction",
            "ENTITY_REGISTRY_ACTION_SUBMITTER_MISSING",
        ));
    }
    let cancel = matches!(
        &intent.payload,
        crate::EntityRegistryActionPayload::Cancel { .. }
    );
    events.push(EntityFrameEvent::Status {
        message: if cancel {
            format!(
                "🛑 EntityRegistry cancel → hashesToSign [nonce={}]",
                intent.action_nonce
            )
        } else {
            format!(
                "📤 EntityRegistry {} → hashesToSign [nonce={}]",
                intent.payload.kind(),
                intent.action_nonce
            )
        },
    });
    let action_hash = encode_hex_prefixed(&intent.action_hash);
    let context = format!(
        "entityRegistryAction:{}:{}:nonce:{}",
        &state.entity_id[state.entity_id.len().saturating_sub(4)..],
        if cancel {
            "cancel"
        } else {
            intent.payload.kind()
        },
        intent.action_nonce
    );
    state.entity_registry_action_state = Some(next);
    Ok(LocalEntityControlResult {
        j_outputs: vec![EntityJOutput::EntityRegistryActionIntent {
            jurisdiction_name,
            intent,
            signer_id,
        }],
        hashes_to_sign: vec![HashToSign {
            hash: action_hash,
            kind: HashType::EntityRegistryAction,
            context,
        }],
        ..LocalEntityControlResult::default()
    })
}

fn apply_provider_cancel(
    state: &mut EntityStateSlice,
    authority: &EntityFrameAuthority,
    board_epoch: u64,
    requested_hash: [u8; 32],
    events: &mut Vec<EntityFrameEvent>,
) -> Result<LocalEntityControlResult, EntityKernelError> {
    let current = state.entity_registry_action_state.clone().ok_or_else(|| {
        invalid(
            "entityRegistryAction",
            "ENTITY_REGISTRY_ACTION_CANCEL_PENDING_MISSING",
        )
    })?;
    let pending = current.pending.as_ref().ok_or_else(|| {
        invalid(
            "entityRegistryAction",
            "ENTITY_REGISTRY_ACTION_CANCEL_PENDING_MISSING",
        )
    })?;
    if pending.action_hash != requested_hash {
        return Err(invalid(
            "entityRegistryAction",
            format!(
                "ENTITY_REGISTRY_ACTION_CANCEL_TARGET_MISMATCH:{}:{}",
                encode_hex_prefixed(&requested_hash),
                encode_hex_prefixed(&pending.action_hash)
            ),
        ));
    }
    let cancelled_kind = pending.payload.executable_kind_code().ok_or_else(|| {
        invalid(
            "entityRegistryAction",
            "ENTITY_REGISTRY_ACTION_CANCEL_ALREADY_PENDING",
        )
    })?;
    let mut base = current;
    base.pending = None;
    state.entity_registry_action_state = Some(base);
    apply_provider_action(
        state,
        authority,
        board_epoch,
        crate::EntityRegistryActionPayload::Cancel {
            cancelled_action_hash: requested_hash,
            cancelled_action_kind: cancelled_kind,
        },
        events,
    )
}

pub fn apply_local_entity_control_tx(
    state: &mut EntityStateSlice,
    tx: LocalEntityControlTx,
    events: &mut Vec<EntityFrameEvent>,
    authority: &EntityFrameAuthority,
    board_epoch: u64,
    accounts: &recovery::AccountViews,
) -> Result<LocalEntityControlResult, EntityKernelError> {
    let mut result = LocalEntityControlResult::default();
    match tx {
        LocalEntityControlTx::Chat { from, message } => {
            if message.is_empty() || message.encode_utf16().count() > 1_000 {
                // Canonical TS treats an invalid user chat as an applied tx
                // with no event. Admission still commits the tx itself.
                return Ok(result);
            }
            events.push(EntityFrameEvent::Text {
                validator_id: trim_ecmascript(&from).to_lowercase(),
                message,
            });
        }
        LocalEntityControlTx::ChatMessage { message } => {
            events.push(EntityFrameEvent::Status { message });
        }
        LocalEntityControlTx::ProfileUpdate(update) => {
            if let Some(pin) = &update.pin_public_account {
                let reject = || {
                    EntityKernelError::rejected("profile-update", "PROFILE_PUBLIC_ACCOUNT_INVALID")
                };
                let account = accounts
                    .get(pin)
                    .filter(|view| view.active)
                    .and_then(|view| view.dispute.as_ref())
                    .ok_or_else(reject)?;
                let chain = authority_jurisdiction_chain_id(authority, "profile-update")?;
                let depository = fixed_hex::<20>(
                    &authority_jurisdiction_text(authority, "profile-update", "depositoryAddress")?,
                    "profile-update",
                    "depositoryAddress",
                )?;
                if !state.profile.is_hub
                    || !state.known_accounts.contains(pin)
                    || account.current_height == 0
                    || chain != U256::from(account.domain.chain_id())
                    || depository != *account.domain.depository_address().bytes()
                {
                    return Err(reject());
                }
                result.envelope_mutations.push((
                    pin.clone(),
                    crate::AccountEnvelopeMutation::PinPublicAccount,
                ));
            }
            apply_profile(state, update)?;
        }
        LocalEntityControlTx::Refused { kind, detail } => {
            return Err(EntityKernelError::rejected(kind, detail));
        }
        LocalEntityControlTx::E2r(tx) => apply_e2r(state, tx, events)?,
        LocalEntityControlTx::Propose(tx) => {
            result.approved_entity_txs = apply_propose(state, tx, authority, events)?;
        }
        LocalEntityControlTx::Vote(tx) => {
            result.approved_entity_txs = apply_vote(state, tx, authority, events)?;
        }
        LocalEntityControlTx::R2r {
            receiving_entity,
            token_id,
            amount,
        } => {
            // The Depository refuses Entity 0: nothing can ever spend what it receives.
            if receiving_entity == [0; 32] {
                return Err(EntityKernelError::rejected("r2r", "RECEIVING_ENTITY_ZERO"));
            }
            let mut candidate = draft_batch_with_candidate(state, token_id, amount, "r2r")?;
            let index = candidate.reserve_to_reserve.len();
            candidate.reserve_to_reserve.push(ReserveToReserve {
                receiving_entity,
                token_id: U256::from(token_id),
                amount,
            });
            let op_type = DraftBatchReserveOpType::ReserveToReserve;
            queue_reserve_spend(state, candidate, op_type, index, "r2r")?;
            events.push(EntityFrameEvent::Status {
                message: format!(
                    "📦 Queued R→R: {amount} token {token_id} to {} (use jBroadcast to commit)",
                    &encode_hex_prefixed(&receiving_entity)[62..]
                ),
            });
        }
        LocalEntityControlTx::R2e {
            receiving_entity,
            token_id,
            amount,
        } => {
            if !is_external_recipient(&receiving_entity) {
                return Err(EntityKernelError::rejected(
                    "r2e",
                    "RECEIVING_ADDRESS_INVALID",
                ));
            }
            let mut candidate = draft_batch_with_candidate(state, token_id, amount, "r2e")?;
            let index = candidate.reserve_to_external_token.len();
            candidate
                .reserve_to_external_token
                .push(ReserveToExternalToken {
                    receiving_entity,
                    token_id: U256::from(token_id),
                    amount,
                });
            let op_type = DraftBatchReserveOpType::ReserveToExternalToken;
            queue_reserve_spend(state, candidate, op_type, index, "r2e")?;
            events.push(EntityFrameEvent::Status {
                message: format!(
                    "📦 Queued R→E: {amount} token {token_id} to {} (use jBroadcast to commit)",
                    &encode_hex_prefixed(&receiving_entity)[58..]
                ),
            });
        }
        LocalEntityControlTx::R2c {
            receiving_entity,
            counterparty,
            token_id,
            amount,
        } => {
            let receiving_entity =
                receiving_entity.unwrap_or(fixed_hex(&state.entity_id, "r2c", "entityId")?);
            CollateralDraft::admit(
                state,
                accounts,
                receiving_entity,
                counterparty,
                token_id,
                amount,
            )?
            .queue(state)?;
            events.push(EntityFrameEvent::Status {
                message: format!(
                    "📦 Queued R→C: {amount} token {token_id} to {}↔{} (use j_broadcast to commit)",
                    &encode_hex_prefixed(&receiving_entity)[62..],
                    &encode_hex_prefixed(&counterparty)[62..]
                ),
            });
        }
        LocalEntityControlTx::JBroadcast {
            fee_overrides,
            automatic,
        } => {
            let send = if automatic {
                Send::Automatic
            } else {
                Send::Explicit
            };
            result = broadcast(state, fee_overrides, send, authority, events, accounts)?
        }
        LocalEntityControlTx::JRebroadcast { gas_bump_bps } => {
            if state
                .j_batch_state
                .as_ref()
                .and_then(|batch| batch.sent_batch.as_ref())
                .is_none()
            {
                events.push(EntityFrameEvent::Status {
                    message: "⚠️ j_rebroadcast skipped: no sentBatch".into(),
                });
                return Ok(result);
            }
            result = broadcast(
                state,
                gas_bump_bps.map(|bps| JBatchFeeOverrides {
                    gas_bump_bps: Some(bps),
                    ..JBatchFeeOverrides::default()
                }),
                Send::Again,
                authority,
                events,
                accounts,
            )?
        }
        LocalEntityControlTx::JAbortSentBatch {
            reason,
            requeue_to_current,
        } => {
            result = recovery::abort_sent_batch(
                state,
                accounts,
                requeue_to_current,
                reason.as_deref(),
                events,
            )?;
        }
        LocalEntityControlTx::JClearBatch { reason } => {
            result.envelope_mutations =
                recovery::clear_draft_batch(state, accounts, reason.as_deref(), events)?;
        }
        LocalEntityControlTx::MintReserves { token_id, amount } => {
            events.push(EntityFrameEvent::Status {
                message: format!("💰 Minting {amount} of token {token_id}"),
            });
            result.j_outputs.push(EntityJOutput::MintReserves {
                jurisdiction_name: authority_jurisdiction_text(authority, "mintReserves", "name")?,
                entity_id: fixed_hex(&state.entity_id, "mintReserves", "entityId")?,
                token_id,
                amount,
                timestamp: state.timestamp,
            });
        }
        LocalEntityControlTx::EntityRegistryTransfer {
            to,
            token_id,
            amount,
        } => {
            result = apply_provider_action(
                state,
                authority,
                board_epoch,
                crate::EntityRegistryActionPayload::Transfer {
                    to,
                    token_id,
                    amount,
                },
                events,
            )?;
        }
        LocalEntityControlTx::EntityRegistryReleaseControlShares {
            recipient,
            control_amount,
            dividend_amount,
            purpose,
        } => {
            result = apply_provider_action(
                state,
                authority,
                board_epoch,
                crate::EntityRegistryActionPayload::ReleaseControlShares {
                    recipient,
                    control_amount,
                    dividend_amount,
                    purpose,
                },
                events,
            )?;
        }
        LocalEntityControlTx::EntityRegistryCancelAction { action_hash } => {
            result = apply_provider_cancel(state, authority, board_epoch, action_hash, events)?;
        }
        LocalEntityControlTx::EntityRegistryProposeControlBoard(tx) => {
            result = apply_control_board_proposal(state, authority, tx, events)?;
        }
        LocalEntityControlTx::EntityRegistryActivateBoard { target_entity_id } => {
            result = apply_activate_board(state, authority, target_entity_id, events)?;
        }
        LocalEntityControlTx::InitOrderbookExt(mut profile) => {
            reject_invalid_hub_profile(&profile)?;
            if state.orderbook.is_none() {
                profile.entity_id = state.entity_id.clone();
                state.orderbook = Some(OrderbookState::empty(10_000));
                state.orderbook_metadata = Some(OrderbookConsensusMetadata {
                    hub_profile: profile,
                    referrals: Default::default(),
                });
            }
        }
        LocalEntityControlTx::SetHubConfig(data) => {
            apply_set_hub_config(state, data, events)?;
            result.hub_policy_updated = true;
        }
        LocalEntityControlTx::SetObservers(observers) => state.observers = observers,
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn final_dispute(counterentity: u8, nonce: u64) -> crate::j_batch::FinalDisputeProof {
        crate::j_batch::FinalDisputeProof {
            counterentity: [counterentity; 32],
            initial_nonce: U256::from(nonce),
            final_nonce: U256::from(nonce + 1),
            proposer_is_left: true,
            initial_proofbody_hash: [0x44; 32],
            final_proofbody: crate::j_batch::ProofBody {
                watch_seed: [0x55; 32],
                left_response_seconds: 1,
                right_response_seconds: 1,
                offdeltas: Vec::new(),
                token_ids: Vec::new(),
                transformers: Vec::new(),
            },
            starter_arguments: Vec::new(),
            other_arguments: Vec::new(),
            sig: vec![0x66; 65],
            started_by_left: true,
            cooperative: false,
            submit_not_before_timestamp: None,
        }
    }

    fn authority() -> EntityFrameAuthority {
        EntityFrameAuthority {
            config: crate::EntityConsensusConfig {
                mode: crate::ConsensusMode::ProposerBased,
                threshold: 1,
                validators: vec!["validator".into()],
                shares: std::collections::BTreeMap::from([("validator".into(), 1)]),
                jurisdiction: None,
            },
            leader_state: crate::EntityLeaderState {
                active_validator_id: "validator".into(),
                view: 0,
                changed_at_height: 0,
            },
        }
    }

    fn provider_authority() -> EntityFrameAuthority {
        let mut authority = authority();
        authority.config.jurisdiction = Some(object(vec![
            ("name", CanonicalValue::String("test".into())),
            (
                "chainId",
                CanonicalValue::Number(
                    xln_rscore_protocol::CanonicalNumber::try_from_u64(31_337).expect("safe chain"),
                ),
            ),
            (
                "entityRegistryAddress",
                CanonicalValue::String(format!("0x{}", "22".repeat(20))),
            ),
            (
                "depositoryAddress",
                CanonicalValue::String(format!("0x{}", "44".repeat(20))),
            ),
        ]));
        authority
    }

    fn quorum_authority() -> EntityFrameAuthority {
        EntityFrameAuthority {
            config: crate::EntityConsensusConfig {
                mode: crate::ConsensusMode::ProposerBased,
                threshold: 2,
                validators: vec!["alice".into(), "bob".into()],
                shares: std::collections::BTreeMap::from([("alice".into(), 1), ("bob".into(), 1)]),
                jurisdiction: None,
            },
            leader_state: crate::EntityLeaderState {
                active_validator_id: "alice".into(),
                view: 0,
                changed_at_height: 0,
            },
        }
    }

    fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
        CanonicalValue::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key.to_string(), value))
                .collect(),
        )
    }

    #[test]
    fn profile_public_account_requires_a_live_hub_account_on_this_stack() {
        use crate::local_financial::test_fixtures::{account_view, dispute_view};
        let owner = format!("0x{}", "11".repeat(32));
        let peer = format!("0x{}", "22".repeat(32));
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::ProfileUpdate,
            object(vec![
                (
                    "profile",
                    object(vec![("entityId", CanonicalValue::String(owner.clone()))]),
                ),
                ("pinPublicAccount", CanonicalValue::String(peer.clone())),
            ]),
        )
        .unwrap();
        let mut state = EntityStateSlice::empty(owner, 1);
        state.known_accounts.insert(peer.clone());
        let mut view = account_view();
        view.dispute = Some(dispute_view());
        let apply = |state: &mut EntityStateSlice, view| {
            apply_local_entity_control_tx(
                state,
                decode_local_entity_control_tx(&tx).unwrap().unwrap(),
                &mut Vec::new(),
                &provider_authority(),
                0,
                &std::collections::BTreeMap::from([(peer.clone(), view)]),
            )
        };
        assert!(apply(&mut state, view.clone()).is_err());
        state.profile.is_hub = true;
        view.active = false;
        assert!(apply(&mut state, view.clone()).is_err());
        view.active = true;
        view.dispute.as_mut().unwrap().current_height = 0;
        assert!(apply(&mut state, view.clone()).is_err());
        view.dispute = Some(dispute_view());
        view.dispute.as_mut().unwrap().domain = xln_rscore_engine::AccountDomain::new(
            31_338,
            dispute_view().domain.depository_address().clone(),
        )
        .unwrap();
        assert!(apply(&mut state, view.clone()).is_err());
        view.dispute = Some(dispute_view());
        assert_eq!(
            apply(&mut state, view).unwrap().envelope_mutations,
            vec![(peer, crate::AccountEnvelopeMutation::PinPublicAccount)]
        );
    }

    #[test]
    fn profile_update_matches_canonical_presence_rules() {
        let entity = format!("0x{}", "11".repeat(32));
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::ProfileUpdate,
            object(vec![(
                "profile",
                object(vec![
                    ("entityId", CanonicalValue::String(entity.clone())),
                    ("name", CanonicalValue::String("  Example  ".into())),
                    (
                        "sectors",
                        CanonicalValue::Array(vec![CanonicalValue::String("finance".into())]),
                    ),
                ]),
            )]),
        )
        .expect("tx");
        let native = decode_local_entity_control_tx(&tx)
            .expect("decode")
            .expect("control");
        let mut state = EntityStateSlice::empty(entity, 1);
        apply_local_entity_control_tx(
            &mut state,
            native,
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("apply");
        assert_eq!(state.profile.name, "Example");
        assert_eq!(state.profile.sectors, ["finance"]);
    }

    fn init_orderbook_tx(reference_token_id: u32, min_trade_size: i64) -> CanonicalEntityTx {
        let number =
            |value| CanonicalValue::Number(xln_rscore_protocol::CanonicalNumber::from_u32(value));
        CanonicalEntityTx::from_frame_projection(
            EntityTxKind::InitOrderbookExt,
            object(vec![
                ("name", CanonicalValue::String("H1".into())),
                (
                    "spreadDistribution",
                    object(vec![
                        ("makerBps", number(0)),
                        ("takerBps", number(10_000)),
                        ("hubBps", number(0)),
                        ("makerReferrerBps", number(0)),
                        ("takerReferrerBps", number(0)),
                    ]),
                ),
                ("referenceTokenId", number(reference_token_id)),
                (
                    "usdQuoteAuthorityEntityId",
                    CanonicalValue::String(format!("0x{}", "22".repeat(32))),
                ),
                (
                    "minTradeSize",
                    CanonicalValue::BigInt(BigInt::from(min_trade_size)),
                ),
            ]),
        )
        .expect("tx")
    }

    fn apply_control(
        state: &mut EntityStateSlice,
        tx: &CanonicalEntityTx,
    ) -> Result<LocalEntityControlResult, EntityKernelError> {
        let native = decode_local_entity_control_tx(tx)
            .expect("decode")
            .expect("control");
        apply_local_entity_control_tx(
            state,
            native,
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
    }

    #[test]
    fn init_orderbook_ext_installs_the_canonical_empty_book_once() {
        let entity = format!("0x{}", "11".repeat(32));
        let mut state = EntityStateSlice::empty(entity.clone(), 1);
        apply_control(&mut state, &init_orderbook_tx(1, 10)).expect("apply");
        assert_eq!(
            state
                .orderbook
                .as_ref()
                .expect("orderbook")
                .max_orders_per_pair,
            10_000
        );
        let profile = &state
            .orderbook_metadata
            .as_ref()
            .expect("metadata")
            .hub_profile;
        assert_eq!(profile.entity_id, entity);
        assert_eq!(
            profile.usd_quote_authority_entity_id,
            format!("0x{}", "22".repeat(32))
        );
    }

    /// The TS Entity document schema refuses these on every restart, so a
    /// committed one bricked recovery. They are typed rejects before mutation.
    #[test]
    fn init_orderbook_ext_rejects_token_zero_and_negative_min_trade_before_mutation() {
        for (tx, expected) in [
            (
                init_orderbook_tx(0, 10),
                "ORDERBOOK_REFERENCE_TOKEN_INVALID:0",
            ),
            (
                init_orderbook_tx(1, -1),
                "ORDERBOOK_MIN_TRADE_SIZE_NEGATIVE:-1",
            ),
        ] {
            let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
            let before = state.clone();
            let error = apply_control(&mut state, &tx).expect_err("typed reject");
            assert!(
                matches!(&error, EntityKernelError::RejectedEntityTx {
                    kind: "initOrderbookExt", detail,
                } if detail == expected),
                "{error}"
            );
            assert_eq!(state, before);
        }
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
        apply_control(&mut state, &init_orderbook_tx(1, 0)).expect("zero minimum trade");
        assert!(state.orderbook.is_some());
    }

    /// A spread below 100% was a silent no-op;
    /// parity: TS hub-config-admission-bounds.test.ts.
    #[test]
    fn init_orderbook_ext_rejects_a_partial_spread() {
        let mut profile = match decode_local_entity_control_tx(&init_orderbook_tx(1, 0))
            .expect("decode")
            .expect("control")
        {
            LocalEntityControlTx::InitOrderbookExt(profile) => profile,
            _ => panic!("init orderbook"),
        };
        profile.spread_distribution.taker_bps = 9_999;
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
        let before = state.clone();
        let error = apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::InitOrderbookExt(profile),
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect_err("typed reject");
        assert!(
            matches!(&error, EntityKernelError::RejectedEntityTx {
                kind: "initOrderbookExt", detail,
            } if detail == "ORDERBOOK_SPREAD_DISTRIBUTION_INVALID:9999"),
            "{error}"
        );
        assert_eq!(state, before);
    }

    #[test]
    fn set_hub_config_rejects_negative_fee_and_threshold_before_mutation() {
        let hub_config = |field: &str, value: i64| {
            CanonicalEntityTx::from_frame_projection(
                EntityTxKind::SetHubConfig,
                object(vec![(field, CanonicalValue::BigInt(BigInt::from(value)))]),
            )
            .expect("tx")
        };
        for (field, expected) in [
            ("baseFee", "HUB_CONFIG_BASE_FEE_NEGATIVE:-1"),
            (
                "minCollateralThreshold",
                "HUB_CONFIG_MIN_COLLATERAL_THRESHOLD_NEGATIVE:-1",
            ),
        ] {
            let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
            let before = state.clone();
            let error =
                apply_control(&mut state, &hub_config(field, -1)).expect_err("typed reject");
            assert!(
                matches!(&error, EntityKernelError::RejectedEntityTx {
                    kind: "setHubConfig", detail,
                } if detail == expected),
                "{error}"
            );
            assert_eq!(state, before);
            apply_control(&mut state, &hub_config(field, 0)).expect("zero is a valid hub amount");
            assert!(state.profile.is_hub);
        }
    }

    /// A signer's out-of-range hub setting was a fatal InvalidLocalEntityTx,
    /// which halted the Runtime; parity: TS hub-config-admission-bounds.test.ts.
    #[test]
    fn set_hub_config_out_of_range_numbers_are_typed_rejects() {
        let number = |value: i64| {
            CanonicalValue::Number(CanonicalNumber::try_from_i64(value).expect("number"))
        };
        let hub_config = |fields: Vec<(&str, CanonicalValue)>| {
            CanonicalEntityTx::from_frame_projection(EntityTxKind::SetHubConfig, object(fields))
                .expect("tx")
        };
        let assert_rejected =
            |state: &mut EntityStateSlice, tx: &CanonicalEntityTx, expected: &str| {
                let before = state.clone();
                let error = apply_control(state, tx).expect_err("typed reject");
                assert!(
                    matches!(&error, EntityKernelError::RejectedEntityTx {
                    kind: "setHubConfig", detail,
                } if detail == expected),
                    "{error}"
                );
                assert_eq!(*state, before);
            };
        for (fields, expected) in [
            (
                vec![("routingFeePPM", number(-1))],
                "HUB_CONFIG_ROUTING_FEE_PPM_NEGATIVE:-1",
            ),
            (
                vec![("rebalanceTimeoutMs", number(-1))],
                "HUB_CONFIG_REBALANCE_TIMEOUT_MS_NEGATIVE:-1",
            ),
            (
                vec![("swapTakerFeeBps", number(10_001))],
                "HUB_CONFIG_SWAP_TAKER_FEE_BPS_INVALID:10001",
            ),
            (
                vec![("swapTakerFeeBps", number(-1))],
                "HUB_CONFIG_SWAP_TAKER_FEE_BPS_INVALID:-1",
            ),
            (
                vec![(
                    "rebalanceLiquidityFeeBps",
                    CanonicalValue::BigInt(BigInt::from(10_001)),
                )],
                "HUB_REBALANCE_LIQUIDITY_FEE_BPS_INVALID:10001",
            ),
            (
                vec![("policyVersion", number(0))],
                "HUB_REBALANCE_POLICY_VERSION_INVALID:0",
            ),
        ] {
            let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
            assert_rejected(&mut state, &hub_config(fields), expected);
        }
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
        let liquidity = |value: i64| CanonicalValue::BigInt(BigInt::from(value));
        apply_control(
            &mut state,
            &hub_config(vec![
                ("policyVersion", number(4)),
                ("rebalanceLiquidityFeeBps", liquidity(5)),
            ]),
        )
        .expect("configure");
        assert_rejected(
            &mut state,
            &hub_config(vec![
                ("policyVersion", number(3)),
                ("rebalanceLiquidityFeeBps", liquidity(5)),
            ]),
            "HUB_REBALANCE_POLICY_VERSION_STALE:3<4",
        );
        assert_rejected(
            &mut state,
            &hub_config(vec![
                ("policyVersion", number(4)),
                ("rebalanceLiquidityFeeBps", liquidity(6)),
            ]),
            "HUB_REBALANCE_POLICY_EQUIVOCATION:version=4",
        );
    }

    #[test]
    fn e2r_appends_one_typed_batch_operation_and_exact_event() {
        let entity = format!("0x{}", "11".repeat(32));
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::E2r,
            object(vec![
                (
                    "contractAddress",
                    CanonicalValue::String(format!("0x{}", "22".repeat(20))),
                ),
                ("amount", CanonicalValue::BigInt(7.into())),
            ]),
        )
        .expect("tx");
        let native = decode_local_entity_control_tx(&tx)
            .expect("decode")
            .expect("control");
        let mut state = EntityStateSlice::empty(entity, 1);
        let mut events = Vec::new();
        apply_local_entity_control_tx(
            &mut state,
            native,
            &mut events,
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("apply");
        let batch = state.j_batch_state.expect("batch");
        assert_eq!(batch.status, JBatchStatus::Accumulating);
        assert_eq!(batch.batch.external_token_to_reserve.len(), 1);
        assert_eq!(
            batch.batch.external_token_to_reserve[0].amount,
            U256::from(7)
        );
        assert_eq!(
            events,
            [EntityFrameEvent::Status {
                message: "📦 Queued E→R: 7 via 0x22222222... (use j_broadcast to commit)".into(),
            }]
        );
    }

    #[test]
    fn e2r_credits_the_named_recipient_and_refuses_an_invalid_one() {
        let decoded = |target: &str| {
            let tx = CanonicalEntityTx::from_frame_projection(
                EntityTxKind::E2r,
                object(vec![
                    (
                        "contractAddress",
                        CanonicalValue::String(format!("0x{}", "22".repeat(20))),
                    ),
                    ("targetEntityId", CanonicalValue::String(target.into())),
                    ("amount", CanonicalValue::BigInt(7.into())),
                ]),
            )
            .expect("tx");
            decode_local_entity_control_tx(&tx)
        };
        let credited = |target: &str| {
            let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
            apply_local_entity_control_tx(
                &mut state,
                decoded(target).expect("decode").expect("control"),
                &mut Vec::new(),
                &authority(),
                0,
                &std::collections::BTreeMap::new(),
            )
            .expect("apply");
            let batch = state.j_batch_state.expect("batch").batch;
            batch.external_token_to_reserve[0].entity
        };
        let recipient = format!("0x{}", "ab".repeat(32));
        assert_eq!(credited(&recipient), [0xab; 32]);
        assert_eq!(credited(&format!(" 0x{} ", "AB".repeat(32))), [0xab; 32]);
        assert_eq!(credited(""), [0x11; 32]);
        for wrong in [
            " ".to_string(),
            "0xab".into(),
            format!("0x{}", "00".repeat(32)),
        ] {
            assert!(matches!(
                decoded(&wrong),
                Err(EntityKernelError::RejectedEntityTx { kind: "e2r", .. })
            ));
        }
    }

    #[test]
    fn deposits_and_transfers_the_depository_refuses_are_rejected_without_mutation() {
        let entity = format!("0x{}", "11".repeat(32));
        let apply = |tx: LocalEntityControlTx| {
            let mut state = EntityStateSlice::empty(entity.clone(), 1);
            state.reserves.insert(1, BigInt::from(10));
            let result = apply_local_entity_control_tx(
                &mut state,
                tx,
                &mut Vec::new(),
                &authority(),
                0,
                &std::collections::BTreeMap::new(),
            );
            (result.map(|_| ()), state.j_batch_state.is_some())
        };
        let nft = |amount: u64| {
            LocalEntityControlTx::E2r(E2r {
                target_entity: None,
                contract_text: format!("0x{}", "22".repeat(20)),
                contract_address: [0x22; 20],
                token_type: TOKEN_TYPE_ERC721,
                external_token_id: U256::from(7_u8),
                internal_token_id: U256::from(1_u8),
                amount: U256::from(amount),
            })
        };
        assert!(matches!(apply(nft(1)), (Ok(()), true)));
        assert!(matches!(
            apply(nft(2)),
            (Err(EntityKernelError::RejectedEntityTx { detail, .. }), false) if detail == "ERC721_AMOUNT_NOT_ONE"
        ));
        let r2r = |receiving_entity: [u8; 32]| LocalEntityControlTx::R2r {
            receiving_entity,
            token_id: 1,
            amount: U256::from(5_u8),
        };
        assert!(matches!(apply(r2r([0x22; 32])), (Ok(()), true)));
        assert!(matches!(
            apply(r2r([0; 32])),
            (Err(EntityKernelError::RejectedEntityTx { detail, .. }), false) if detail == "RECEIVING_ENTITY_ZERO"
        ));
    }

    #[test]
    fn reserve_admission_simulates_entire_draft_and_preserves_prior_on_reject() {
        let entity = format!("0x{}", "11".repeat(32));
        let mut state = EntityStateSlice::empty(entity, 1);
        state.reserves.insert(1, BigInt::from(10));
        let first = LocalEntityControlTx::R2r {
            receiving_entity: [0x22; 32],
            token_id: 1,
            amount: U256::from(7),
        };
        apply_local_entity_control_tx(
            &mut state,
            first,
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("first fits");
        let second = LocalEntityControlTx::R2r {
            receiving_entity: [0x33; 32],
            token_id: 1,
            amount: U256::from(4),
        };
        let error = apply_local_entity_control_tx(
            &mut state,
            second,
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect_err("whole draft exceeds reserve");
        assert!(
            error
                .to_string()
                .contains("Insufficient spendable reserve: have")
        );
        assert_eq!(
            state
                .j_batch_state
                .as_ref()
                .unwrap()
                .batch
                .reserve_to_reserve
                .len(),
            1
        );
    }

    #[test]
    fn open_outgoing_debt_reduces_draft_reserve_without_full_ledger_scan() {
        let entity = format!("0x{}", "11".repeat(32));
        let mut state = EntityStateSlice::empty(entity.clone(), 1);
        state.reserves.insert(1, BigInt::from(10));
        state.out_debts_by_token = Some(
            crate::DebtLedger::from_entries([crate::DebtEntry {
                debt_id: "debt-1".into(),
                token_id: 1,
                debtor: entity,
                creditor: format!("0x{}", "22".repeat(32)),
                counterparty: format!("0x{}", "22".repeat(32)),
                direction: crate::DebtDirection::Out,
                created_amount: BigInt::from(4),
                paid_amount: BigInt::from(0),
                remaining_amount: BigInt::from(4),
                created_debt_index: 1,
                current_debt_index: 1,
                created_at_block: 1,
                created_seq: BigInt::from(1),
                created_tx_hash: format!("0x{}", "aa".repeat(32)),
                last_updated_block: 1,
                last_updated_tx_hash: format!("0x{}", "aa".repeat(32)),
                last_event_type: crate::DebtEventType::Created,
            }])
            .expect("ledger"),
        );
        let tx = LocalEntityControlTx::R2r {
            receiving_entity: [0x33; 32],
            token_id: 1,
            amount: U256::from(7),
        };
        let error = apply_local_entity_control_tx(
            &mut state,
            tx,
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect_err("debt is paid before reserve transfer");
        assert!(
            error
                .to_string()
                .contains("Insufficient spendable reserve: have")
        );
        assert!(state.j_batch_state.is_none());
    }

    #[test]
    fn sent_batch_does_not_block_a_new_independent_draft() {
        let entity = format!("0x{}", "11".repeat(32));
        let mut state = EntityStateSlice::empty(entity, 1);
        state.reserves.insert(1, BigInt::from(10));
        state.j_batch_state = Some(JBatchState {
            sent_batch: Some(SentJBatch {
                batch: JBatch::default(),
                batch_hash: [0x44; 32],
                encoded_batch: vec![0x55],
                entity_nonce: 1,
                first_submitted_at: 1,
                last_submitted_at: 1,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            status: JBatchStatus::Sent,
            ..JBatchState::default()
        });
        apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::R2r {
                receiving_entity: [0x22; 32],
                token_id: 1,
                amount: U256::from(6),
            },
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("TS permits draft accumulation while a prior batch is sent");
        let batch = state.j_batch_state.unwrap();
        assert!(batch.sent_batch.is_some());
        assert_eq!(batch.batch.reserve_to_reserve.len(), 1);
    }

    /// The batch that a broadcast takes from `draft`, and the draft that stays behind.
    fn take_next(draft: &JBatch, now_sec: u64, automatic: bool) -> (JBatch, JBatch) {
        let state = JBatchState {
            batch: draft.clone(),
            ..JBatchState::default()
        };
        let next = next_broadcast(&state, now_sec, automatic).expect("selectable");
        let next = next.expect("waiting work");
        (next.selected, next.draft)
    }

    #[test]
    fn broadcast_selects_one_finalizer_and_preserves_unrelated_remainder() {
        let source = JBatch {
            reserve_to_reserve: vec![ReserveToReserve {
                receiving_entity: [0x22; 32],
                token_id: U256::one(),
                amount: U256::from(7),
            }],
            dispute_finalizations: vec![final_dispute(0x33, 1), final_dispute(0x44, 3)],
            ..JBatch::default()
        };
        let (selected, remainder) = take_next(&source, 1_000_000, true);
        assert_eq!(
            selected.dispute_finalizations,
            source.dispute_finalizations[..1]
        );
        assert!(selected.reserve_to_reserve.is_empty());
        assert_eq!(
            remainder.dispute_finalizations,
            source.dispute_finalizations[1..]
        );
        assert_eq!(remainder.reserve_to_reserve, source.reserve_to_reserve);
    }

    fn word(index: usize) -> [u8; 32] {
        let mut word = [0; 32];
        word[31] = u8::try_from(index).expect("small index");
        word
    }

    fn body(bytes: usize) -> crate::j_batch::ProofBody {
        let mut body = final_dispute(1, 1).final_proofbody;
        body.transformers = vec![crate::j_batch::TransformerClause {
            transformer_address: [0x11; 20],
            encoded_batch: vec![0x11; bytes],
            allowances: Vec::new(),
        }];
        body
    }

    fn start(index: usize, bytes: usize) -> crate::j_batch::InitialDisputeProof {
        crate::j_batch::InitialDisputeProof {
            counterentity: word(index),
            nonce: U256::one(),
            proposer_is_left: true,
            proofbody_hash: [2; 32],
            watch_seed: [3; 32],
            initial_proofbody: body(bytes),
            sig: vec![0x66; 65],
            starter_initial_arguments: Vec::new(),
            starter_counter_arguments: Vec::new(),
            starter_counter_proofbody_hash: [0; 32],
        }
    }

    fn counter(index: usize, bytes: usize) -> crate::j_batch::CounterDisputeProof {
        crate::j_batch::CounterDisputeProof {
            counterentity: word(index),
            initial_nonce: U256::one(),
            initial_proofbody_hash: [2; 32],
            counter_nonce: U256::from(2),
            proposer_is_left: true,
            counter_proofbody: body(bytes),
            sig: vec![0x66; 65],
        }
    }

    /// Send `draft` until it is empty; each batch must encode and keep FIFO order.
    fn drain(mut draft: JBatch) -> Vec<JBatch> {
        let mut sent = Vec::new();
        while !batch_empty(&draft) {
            let (selected, rest) = take_next(&draft, 1, true);
            crate::j_batch::encode_j_batch(&selected).expect("valid batch");
            assert!(!batch_empty(&selected), "no progress");
            let starts = [&selected.dispute_starts[..], &rest.dispute_starts].concat();
            assert_eq!(starts, draft.dispute_starts);
            let counters = [&selected.counter_disputes[..], &rest.counter_disputes].concat();
            assert_eq!(counters, draft.counter_disputes);
            sent.push(selected);
            draft = rest;
        }
        sent
    }

    #[test]
    fn a_33rd_known_secret_waits_and_the_exit_leaves_after_the_last_one() {
        let reveals = (0..33)
            .map(|index| crate::j_batch::SecretReveal {
                transformer: [0x11; 20],
                secret: word(index + 1),
            })
            .collect::<Vec<_>>();
        let exit = final_dispute(0x70, 1);
        let sent = drain(JBatch {
            reveal_secrets: reveals.clone(),
            dispute_finalizations: vec![exit.clone()],
            ..JBatch::default()
        });
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0].reveal_secrets, reveals[..32]);
        assert!(sent[0].dispute_finalizations.is_empty());
        assert_eq!(sent[1].reveal_secrets, reveals[32..]);
        assert!(sent[1].dispute_finalizations.is_empty());
        assert_eq!(sent[2].dispute_finalizations, [exit]);
    }

    #[test]
    fn too_many_dispute_ops_leave_in_several_valid_batches_oldest_first() {
        let shape = |sent: Vec<JBatch>| {
            sent.iter()
                .map(|batch| {
                    (
                        batch.dispute_starts.len(),
                        batch.counter_disputes.len(),
                        batch.reveal_secrets.len(),
                    )
                })
                .collect::<Vec<_>>()
        };
        let reveals = |count: usize| {
            (0..count)
                .map(|index| crate::j_batch::SecretReveal {
                    transformer: [0x11; 20],
                    secret: word(index + 1),
                })
                .collect::<Vec<_>>()
        };
        // Evidence leaves first and the starts follow, each up to its contract limit.
        let many = JBatch {
            dispute_starts: (0..9).map(|index| start(index, 32)).collect(),
            counter_disputes: (0..9).map(|index| counter(100 + index, 32)).collect(),
            hash_ladder_registrations: (0..4)
                .map(|index| HashLadderRegistration {
                    full_hash: word(index),
                    partial_root: [0x68; 32],
                    witness: HashLadderWitness {
                        fill_ratio: 1,
                        full_secret: [0; 32],
                        reveals: [[1; 32], [2; 32], [3; 32], [4; 32]],
                    },
                })
                .collect(),
            reveal_secrets: reveals(32),
            ..JBatch::default()
        };
        assert_eq!(
            shape(drain(many)),
            [(0, 8, 32), (0, 1, 0), (8, 0, 0), (1, 0, 0)]
        );
        // TS vector: seven small counters and two of 150,000 bytes.
        let mut counters = (0..7)
            .map(|index| counter(100 + index, 32))
            .collect::<Vec<_>>();
        counters.extend([counter(107, 150_000), counter(108, 150_000)]);
        let large = JBatch {
            counter_disputes: counters,
            ..JBatch::default()
        };
        assert_eq!(shape(drain(large)), [(0, 8, 0), (0, 1, 0)]);
        // Over the byte limit the newest start yields.
        let mixed = JBatch {
            dispute_starts: vec![start(1, 150_000), start(2, 150_000)],
            counter_disputes: vec![counter(3, 100_000)],
            ..JBatch::default()
        };
        assert_eq!(shape(drain(mixed)), [(0, 1, 0), (1, 0, 0), (1, 0, 0)]);
    }

    #[test]
    fn a_finalization_is_the_first_to_yield_to_the_byte_limit() {
        let mut exit = final_dispute(0x70, 1);
        exit.final_proofbody = body(150_000);
        let sent = drain(JBatch {
            dispute_starts: vec![start(1, 150_000)],
            dispute_finalizations: vec![exit],
            ..JBatch::default()
        });
        let finalizations = sent.iter().map(|batch| batch.dispute_finalizations.len());
        assert_eq!(finalizations.collect::<Vec<_>>(), [0, 1]);
    }

    #[test]
    fn a_draft_longer_than_one_batch_survives_a_restart() {
        let state = JBatchState {
            batch: JBatch {
                dispute_finalizations: vec![final_dispute(0x70, 1), final_dispute(0x71, 1)],
                ..JBatch::default()
            },
            status: JBatchStatus::Accumulating,
            ..JBatchState::default()
        };
        let stored = crate::j_batch::canonical_j_batch_state(&state).expect("stored");
        let restored = crate::j_batch::decode_canonical_j_batch_state(&stored).expect("restored");
        assert_eq!(restored, state);
    }

    #[test]
    fn dispute_work_never_takes_the_room_of_ordinary_operations() {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
        state.reserves.insert(1, BigInt::from(1_000));
        state.j_batch_state = Some(JBatchState {
            batch: JBatch {
                dispute_finalizations: vec![final_dispute(0x22, 1); 60],
                ..JBatch::default()
            },
            status: JBatchStatus::Sent,
            ..JBatchState::default()
        });
        let mut send = |peer: usize| {
            // Entity 0 is refused before any room check, so peers start at 1.
            let tx = LocalEntityControlTx::R2r {
                receiving_entity: word(peer + 1),
                token_id: 1,
                amount: U256::one(),
            };
            apply_local_entity_control_tx(
                &mut state,
                tx,
                &mut Vec::new(),
                &authority(),
                0,
                &std::collections::BTreeMap::new(),
            )
        };
        for peer in 0..50 {
            send(peer).expect("room");
        }
        let refused = |error: EntityKernelError, expected: &str| {
            matches!(
                error.into_user_reject(),
                EntityKernelError::RejectedEntityTx { kind, detail }
                    if kind == expected && detail.starts_with("J_BATCH_LIMIT_EXCEEDED:")
            )
        };
        assert!(refused(send(50).expect_err("the 51st operation"), "r2r"));
        let deposit = LocalEntityControlTx::E2r(E2r {
            target_entity: None,
            contract_text: format!("0x{}", "22".repeat(20)),
            contract_address: [0x22; 20],
            token_type: 0,
            external_token_id: U256::zero(),
            internal_token_id: U256::zero(),
            amount: U256::one(),
        });
        let error = apply_local_entity_control_tx(
            &mut state,
            deposit,
            &mut Vec::new(),
            &authority(),
            0,
            &std::collections::BTreeMap::new(),
        );
        assert!(refused(error.expect_err("the 51st operation"), "e2r"));
        // New work never changes the status of a sent batch.
        let status = state.j_batch_state.as_ref().map(|batch| batch.status);
        assert_eq!(status, Some(JBatchStatus::Sent));
    }

    #[test]
    fn funding_stops_at_the_contract_pair_limits() {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
        for token in 1..=5 {
            state.reserves.insert(token, BigInt::from(1_000));
        }
        let mut fund = |token, peer| {
            try_queue_reserve_to_collateral(&mut state, [0x11; 32], word(peer), token, U256::one())
        };
        for token in 1..=4 {
            for peer in 0..64 {
                fund(token, peer).expect("pair");
            }
            fund(token, 0).expect("a known pair only grows");
        }
        for (token, peer) in [(1, 64), (5, 0)] {
            let error = fund(token, peer).expect_err("contract limit");
            assert!(error.to_string().contains("J_BATCH_LIMIT_EXCEEDED:pairs"));
        }
    }

    #[test]
    fn timed_exit_stays_mutable_until_deadline_without_blocking_other_work() {
        let mut exit = final_dispute(0x22, 8);
        exit.submit_not_before_timestamp = Some(130);
        let source = JBatch {
            reserve_to_reserve: vec![ReserveToReserve {
                receiving_entity: [0x44; 32],
                token_id: U256::one(),
                amount: U256::one(),
            }],
            dispute_finalizations: vec![exit.clone()],
            ..JBatch::default()
        };
        let (early, waiting) = take_next(&source, 129, false);
        assert!(early.dispute_finalizations.is_empty());
        assert_eq!(early.reserve_to_reserve, source.reserve_to_reserve);
        assert_eq!(waiting.dispute_finalizations, vec![exit.clone()]);
        let (ready, remainder) = take_next(&waiting, 130, true);
        assert_eq!(ready.dispute_finalizations, vec![exit]);
        assert!(batch_empty(&remainder));
    }

    #[test]
    fn broadcast_keeps_erc20_withdrawal_out_of_a_hash_ladder_batch() {
        let withdrawal = ReserveToExternalToken {
            receiving_entity: [0x99; 32],
            token_id: U256::one(),
            amount: U256::from(7),
        };
        let source = JBatch {
            reserve_to_external_token: vec![withdrawal.clone()],
            hash_ladder_registrations: vec![HashLadderRegistration {
                full_hash: [0x67; 32],
                partial_root: [0x68; 32],
                witness: HashLadderWitness {
                    fill_ratio: 1,
                    full_secret: [0; 32],
                    reveals: [[1; 32], [2; 32], [3; 32], [4; 32]],
                },
            }],
            ..JBatch::default()
        };
        let (selected, remainder) = take_next(&source, 1_000_000, true);
        assert_eq!(selected.hash_ladder_registrations.len(), 1);
        assert!(selected.reserve_to_external_token.is_empty());
        assert!(remainder.hash_ladder_registrations.is_empty());
        assert_eq!(remainder.reserve_to_external_token, vec![withdrawal]);
    }

    /// Parity target: `a broadcast signs only fees that a restart can read back, as Rust does` in
    /// `core/__tests__/entity/tx/j-superseded-batch.test.ts`.
    #[test]
    fn a_broadcast_signs_only_fees_that_a_restart_can_read_back() {
        let number =
            |value| CanonicalValue::Number(CanonicalNumber::try_from_i64(value).expect("number"));
        let text = |value: &str| CanonicalValue::String(value.into());
        let decoded = |fees: Vec<(&str, CanonicalValue)>| {
            let tx = CanonicalEntityTx::from_frame_projection(
                EntityTxKind::JBroadcast,
                object(vec![("feeOverrides", object(fees))]),
            )
            .expect("tx");
            decode_local_entity_control_tx(&tx)
        };
        assert_eq!(
            decoded(vec![
                ("gasBumpBps", number(50_000)),
                ("maxFeePerGasWei", text("2")),
            ])
            .expect("decode"),
            Some(LocalEntityControlTx::JBroadcast {
                fee_overrides: Some(JBatchFeeOverrides {
                    gas_bump_bps: Some(50_000),
                    max_fee_per_gas_wei: Some("2".into()),
                    max_priority_fee_per_gas_wei: None,
                }),
                automatic: false,
            })
        );
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../core/__tests__/rscore/admission-domain-vectors.json"
        ))
        .expect("shared vectors");
        let bump = |value: String| {
            CanonicalValue::Number(CanonicalNumber::parse_js_canonical(&value).expect("number"))
        };
        let accepted = bump(
            vectors["gasBumpBps"]["accepted"]
                .as_u64()
                .expect("number")
                .to_string(),
        );
        assert!(decoded(vec![("gasBumpBps", accepted)]).is_ok());
        let refused = vectors["gasBumpBps"]["refused"].as_str().expect("text");
        for wrong in [
            ("gasBumpBps", bump(refused.into())),
            ("gasPrice", text("1")),
            ("maxFeePerGasWei", text("")),
            ("gasBumpBps", number(-1)),
            ("gasBumpBps", text("5")),
        ] {
            assert!(decoded(vec![wrong.clone()]).is_err(), "{wrong:?}");
        }
        // Unsafe, negative, fractional or no number at all: one reason.
        for wrong in [
            bump(refused.into()),
            number(-1),
            bump("1.5".into()),
            text("5"),
        ] {
            assert_eq!(
                decoded(vec![("gasBumpBps", wrong)]),
                Err(invalid("j_broadcast", "gasBumpBps:SAFE_UINT"))
            );
        }
    }

    /// TS `the mark is true or absent`.
    #[test]
    fn the_mark_of_an_automatic_broadcast_is_true_or_absent() {
        let decoded = |value| {
            let tx = CanonicalEntityTx::from_frame_projection(
                EntityTxKind::JBroadcast,
                CanonicalValue::Object(vec![("automatic".into(), value)]),
            )
            .expect("projection");
            decode_local_entity_control_tx(&tx)
        };
        assert_eq!(
            decoded(CanonicalValue::Bool(true)).expect("decode"),
            Some(LocalEntityControlTx::JBroadcast {
                fee_overrides: None,
                automatic: true,
            })
        );
        assert!(decoded(CanonicalValue::Bool(false)).is_err());
        assert!(decoded(CanonicalValue::String("true".into())).is_err());
    }

    /// TS `money that a signed move still waits to spend cannot be promised again`.
    #[test]
    fn a_signed_batch_that_waits_keeps_its_reserve() {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 1);
        state.reserves.insert(1, BigInt::from(1_000));
        let transfer = |amount: u64| ReserveToReserve {
            receiving_entity: [0x22; 32],
            token_id: U256::one(),
            amount: U256::from(amount),
        };
        state.j_batch_state = Some(JBatchState {
            recovery_batches: vec![JBatch {
                reserve_to_reserve: vec![transfer(900)],
                ..JBatch::default()
            }],
            ..JBatchState::default()
        });
        let mut send = |amount: u64| {
            apply_local_entity_control_tx(
                &mut state,
                LocalEntityControlTx::R2r {
                    receiving_entity: [0x22; 32],
                    token_id: 1,
                    amount: U256::from(amount),
                },
                &mut Vec::new(),
                &authority(),
                0,
                &std::collections::BTreeMap::new(),
            )
        };
        assert!(send(101).is_err());
        send(100).expect("the rest of the reserve");
        let lane = state.j_batch_state.expect("lane");
        assert_eq!(lane.batch.reserve_to_reserve, vec![transfer(100)]);
    }

    /// TS `sending again without a new approval keeps the signed price`.
    #[test]
    fn sending_again_without_a_new_approval_keeps_the_signed_price() {
        let approved = JBatchFeeOverrides {
            max_fee_per_gas_wei: Some("30".into()),
            max_priority_fee_per_gas_wei: Some("2".into()),
            ..JBatchFeeOverrides::default()
        };
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 99);
        state.reserves.insert(1, BigInt::from(10));
        let mut apply = |tx| {
            let result = apply_local_entity_control_tx(
                &mut state,
                tx,
                &mut Vec::new(),
                &provider_authority(),
                0,
                &std::collections::BTreeMap::new(),
            )
            .expect("command");
            result
                .j_outputs
                .into_iter()
                .find_map(|output| match output {
                    EntityJOutput::BatchIntent { fee_overrides, .. } => Some(fee_overrides),
                    _ => None,
                })
        };
        apply(LocalEntityControlTx::R2r {
            receiving_entity: [0x22; 32],
            token_id: 1,
            amount: U256::from(7),
        });
        let sent = apply(LocalEntityControlTx::JBroadcast {
            fee_overrides: Some(approved.clone()),
            automatic: false,
        });
        assert_eq!(sent, Some(Some(approved.clone())));
        let again = |gas_bump_bps| LocalEntityControlTx::JRebroadcast { gas_bump_bps };
        assert_eq!(apply(again(None)), Some(Some(approved)));
        let bump = JBatchFeeOverrides {
            gas_bump_bps: Some(1250),
            ..JBatchFeeOverrides::default()
        };
        assert_eq!(apply(again(Some(1250))), Some(Some(bump)));
    }

    #[test]
    fn broadcast_emits_typescript_status_events_in_canonical_order() {
        let entity = format!("0x{}", "11".repeat(32));
        let mut state = EntityStateSlice::empty(entity, 99);
        state.j_batch_state = Some(JBatchState {
            batch: JBatch {
                dispute_finalizations: vec![final_dispute(0x33, 1)],
                ..JBatch::default()
            },
            ..JBatchState::default()
        });
        let mut events = Vec::new();
        let result = apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::JBroadcast {
                fee_overrides: None,
                automatic: false,
            },
            &mut events,
            &provider_authority(),
            0,
            &std::collections::BTreeMap::new(),
        )
        .expect("broadcast");
        assert_eq!(result.hashes_to_sign.len(), 1);
        assert_eq!(
            events,
            [
                EntityFrameEvent::Status {
                    message: "📤 Batch (1 ops) → hashesToSign [nonce=1]".into(),
                },
                EntityFrameEvent::Status {
                    message: "⚖️ Dispute operations broadcast before ordinary queued operations"
                        .into(),
                },
            ]
        );
    }

    #[test]
    fn broadcast_retry_pending_is_rejected_without_blocking_next_draft() {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 99);
        state.reserves.insert(1, BigInt::from(10));
        state.j_batch_state = Some(JBatchState {
            batch: JBatch {
                reserve_to_reserve: vec![ReserveToReserve {
                    receiving_entity: [0x22; 32],
                    token_id: U256::one(),
                    amount: U256::from(2),
                }],
                ..JBatch::default()
            },
            ..JBatchState::default()
        });
        let authority = provider_authority();
        apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::JBroadcast {
                fee_overrides: None,
                automatic: false,
            },
            &mut Vec::new(),
            &authority,
            0,
            &std::collections::BTreeMap::new(),
        )
        .unwrap();
        let before = state.clone();
        let error = apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::JBroadcast {
                fee_overrides: None,
                automatic: false,
            },
            &mut Vec::new(),
            &authority,
            0,
            &std::collections::BTreeMap::new(),
        )
        .unwrap_err();
        assert!(matches!(error, EntityKernelError::RejectedEntityTx {
            kind: "j_broadcast", ref detail,
        } if detail == "SENT_BATCH_PENDING"));
        assert_eq!(state, before);
        apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::R2r {
                receiving_entity: [0x33; 32],
                token_id: 1,
                amount: U256::from(3),
            },
            &mut Vec::new(),
            &authority,
            0,
            &std::collections::BTreeMap::new(),
        )
        .unwrap();
        assert_eq!(
            state.j_batch_state.as_ref().unwrap().sent_batch,
            before.j_batch_state.unwrap().sent_batch
        );
        assert_eq!(
            state.j_batch_state.unwrap().batch.reserve_to_reserve[0].amount,
            U256::from(3)
        );
    }

    #[test]
    fn prepare_new_broadcast_scrubs_draft_before_superseding_sent_batch() {
        let owner = [0x11; 32];
        let account_x = [0x22; 32];
        let account_y = [0x33; 32];
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 100_000);
        state.j_batch_state = Some(JBatchState {
            batch: JBatch {
                reserve_to_collateral: vec![ReserveToCollateral {
                    receiving_entity: owner,
                    token_id: U256::from(1),
                    pairs: vec![EntityAmount {
                        entity: account_y,
                        amount: U256::from(5),
                    }],
                }],
                ..JBatch::default()
            },
            sent_batch: Some(SentJBatch {
                batch: JBatch {
                    reserve_to_collateral: vec![ReserveToCollateral {
                        receiving_entity: owner,
                        token_id: U256::from(1),
                        pairs: vec![EntityAmount {
                            entity: account_x,
                            amount: U256::from(7),
                        }],
                    }],
                    ..JBatch::default()
                },
                batch_hash: [0x44; 32],
                encoded_batch: vec![],
                entity_nonce: 1,
                first_submitted_at: 1_000,
                last_submitted_at: 1_000,
                submit_attempts: 1,
                fee_overrides: None,
                transaction_hash: None,
                last_failure: None,
                terminal_failure: None,
            }),
            status: JBatchStatus::Sent,
            ..JBatchState::default()
        });
        let mut accounts = recovery::AccountViews::new();
        let mut view_x = crate::local_financial::test_fixtures::account_view();
        let mut dispute_x = crate::local_financial::test_fixtures::dispute_view();
        dispute_x.active_dispute = Some(CanonicalValue::Object(vec![(
            "observedOnChain".into(),
            CanonicalValue::Bool(true),
        )]));
        view_x.dispute = Some(dispute_x);
        accounts.insert(format!("0x{}", "22".repeat(32)), view_x);

        let mut view_y = crate::local_financial::test_fixtures::account_view();
        let mut dispute_y = crate::local_financial::test_fixtures::dispute_view();
        dispute_y.active_dispute = Some(CanonicalValue::Object(vec![(
            "observedOnChain".into(),
            CanonicalValue::Bool(false),
        )]));
        view_y.dispute = Some(dispute_y);
        accounts.insert(format!("0x{}", "33".repeat(32)), view_y);

        let mut events = Vec::new();
        prepare_new_broadcast(&mut state, &accounts, &mut events).unwrap();
        let lane = state.j_batch_state.as_ref().unwrap();
        assert!(lane.sent_batch.is_none());
        assert!(lane.batch.reserve_to_collateral.is_empty());
        assert!(
            lane.recovery_batches
                .iter()
                .all(|batch| batch.reserve_to_collateral.is_empty()),
            "Account Y's refused draft op must be dropped before superseding sent_batch"
        );
    }

    #[test]
    fn proposal_waits_for_weighted_quorum_then_executes_once() {
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 99);
        let board_hash = format!("0x{}", "22".repeat(32));
        let action = object(vec![
            ("type", CanonicalValue::String("collective_message".into())),
            (
                "data",
                object(vec![("message", CanonicalValue::String("ship".into()))]),
            ),
        ]);
        let mut events = Vec::new();
        let proposed = apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::Propose(EntityPropose {
                proposer: "alice".into(),
                action,
                board_hash: board_hash.clone(),
                board_epoch: 7,
                command_nonce: BigInt::from(1_u8),
            }),
            &mut events,
            &quorum_authority(),
            7,
            &std::collections::BTreeMap::new(),
        )
        .expect("propose");
        assert!(proposed.approved_entity_txs.is_empty());
        let proposal_id = state.proposals.keys().next().expect("pending").clone();
        assert!(events.is_empty());

        let voted = apply_local_entity_control_tx(
            &mut state,
            LocalEntityControlTx::Vote(EntityVote {
                proposal_id,
                voter: "bob".into(),
                choice: crate::EntityVoteChoice::Yes,
                comment: Some("ok".into()),
                board_hash,
                board_epoch: 7,
            }),
            &mut events,
            &quorum_authority(),
            7,
            &std::collections::BTreeMap::new(),
        )
        .expect("vote");
        assert!(voted.approved_entity_txs.is_empty());
        assert!(state.proposals.is_empty());
        assert_eq!(
            events,
            [EntityFrameEvent::Status {
                message: "[COLLECTIVE] ship".into(),
            }]
        );
    }

    /// Parity target: the last votes of `restores a pending vote with its comment, rejects a second
    /// vote and closes when quorum is unreachable` in `entity-registry-action-flow.test.ts`.
    #[test]
    fn an_abstaining_share_counts_against_the_quorum() {
        let mut authority = quorum_authority();
        authority.config.validators.push("carol".into());
        authority.config.shares.insert("carol".into(), 1);
        let board_hash = format!("0x{}", "22".repeat(32));
        let mut state = EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 99);
        let apply = |state: &mut EntityStateSlice, tx| {
            apply_local_entity_control_tx(
                state,
                tx,
                &mut Vec::new(),
                &authority,
                7,
                &std::collections::BTreeMap::new(),
            )
            .expect("governance")
        };
        let action = object(vec![
            ("type", CanonicalValue::String("collective_message".into())),
            (
                "data",
                object(vec![("message", CanonicalValue::String("ship".into()))]),
            ),
        ]);
        apply(
            &mut state,
            LocalEntityControlTx::Propose(EntityPropose {
                proposer: "alice".into(),
                action,
                board_hash: board_hash.clone(),
                board_epoch: 7,
                command_nonce: BigInt::from(1_u8),
            }),
        );
        let proposal_id = state.proposals.keys().next().expect("pending").clone();
        for (voter, choice, pending) in [
            ("bob", crate::EntityVoteChoice::Abstain, 1),
            ("carol", crate::EntityVoteChoice::No, 0),
        ] {
            let vote = EntityVote {
                proposal_id: proposal_id.clone(),
                voter: voter.into(),
                choice,
                comment: None,
                board_hash: board_hash.clone(),
                board_epoch: 7,
            };
            apply(&mut state, LocalEntityControlTx::Vote(vote));
            assert_eq!(state.proposals.len(), pending, "{voter}");
        }
    }

    #[test]
    fn provider_transfer_commits_one_intent_and_exact_typescript_hash() {
        let entity = format!("0x{}", "11".repeat(32));
        let tx = CanonicalEntityTx::from_frame_projection(
            EntityTxKind::EntityRegistryTransfer,
            object(vec![
                (
                    "to",
                    CanonicalValue::String(format!("0x{}", "33".repeat(20))),
                ),
                ("tokenId", CanonicalValue::BigInt(5.into())),
                ("amount", CanonicalValue::BigInt(9.into())),
            ]),
        )
        .expect("tx");
        let native = decode_local_entity_control_tx(&tx)
            .expect("decode")
            .expect("control");
        let mut state = EntityStateSlice::empty(entity, 99);
        let transfer = |state: &mut EntityStateSlice| {
            apply_local_entity_control_tx(
                state,
                native.clone(),
                &mut Vec::new(),
                &provider_authority(),
                7,
                &std::collections::BTreeMap::new(),
            )
        };
        // Parity target: `requireCertifiedBoardEpoch` in `entity-registry-action.ts`.
        let refused = transfer(&mut state).expect_err("an Entity without a registered board");
        assert!(
            refused.to_string().contains("BOARD_AUTHORITY_MISSING"),
            "{refused}"
        );
        assert_eq!(state.entity_registry_action_state, None);
        let mut boards = crate::CertifiedBoardState::empty([0x77; 32]);
        boards
            .put(crate::CertifiedBoardRecord {
                stack_key: [0x77; 32],
                entity_id: [0x11; 32],
                board_hash: [0x55; 32],
                board_epoch: 7,
                previous_board_hash: [0; 32],
                previous_board_valid_until: 0,
                previous_board_hash_2: [0; 32],
                previous_board_valid_until_2: 0,
                source: crate::CertifiedBoardSource::EntityRegistered,
            })
            .expect("board");
        state.certified_board_state = Some(boards);
        let result = transfer(&mut state).expect("apply");
        let pending = state
            .entity_registry_action_state
            .as_ref()
            .and_then(|state| state.pending.as_ref())
            .expect("pending intent");
        assert_eq!(
            encode_hex_prefixed(&pending.action_hash),
            "0x7b47e48377e20de225763b037cee9fedadb386ee355ca6e554478e7518eaee97"
        );
        assert_eq!(result.j_outputs.len(), 1);
        assert_eq!(result.hashes_to_sign.len(), 1);
    }
}
