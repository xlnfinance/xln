//! Signed public projection of an actual owned Entity slot.
use crate::{RuntimeEntityReplica, RuntimeEntityState};
use num_bigint::BigInt;
use serde_json::Value;
use sha3::{Digest, Keccak256};
use xln_rscore_batch::{AccountId, ResidentConsensusEngine};
use xln_rscore_entity_kernel::{
    CanonicalEntityTx, EntityFrameAuthority, EntityStateSlice, EntityTxKind, HashToSign, HashType,
    current_entity_command_board_hash,
};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue, encode_canonical_consensus_bytes};

#[derive(Clone, Debug)]
pub struct ProfileTransportIdentity {
    pub runtime_id: String,
    pub runtime_encryption_public_key: String,
    pub ws_url: String,
}

fn bytes_hex(value: &[u8]) -> String {
    format!("0x{}", hex::encode(value))
}
fn keccak(value: &[u8]) -> [u8; 32] {
    Keccak256::digest(value).into()
}

fn canonical_field<'a>(value: &'a CanonicalValue, field: &str) -> Option<&'a CanonicalValue> {
    let CanonicalValue::Object(fields) = value else {
        return None;
    };
    fields
        .iter()
        .find_map(|(name, value)| (name == field).then_some(value))
}

fn profile_jurisdiction(value: Option<&CanonicalValue>) -> Option<CanonicalValue> {
    let value = value?;
    let CanonicalValue::String(name) = canonical_field(value, "name")? else {
        return None;
    };
    if name.trim().is_empty() {
        return None;
    }
    let mut fields = vec![(
        "name".into(),
        CanonicalValue::String(name.trim().to_owned()),
    )];
    if let Some(chain_id) = canonical_field(value, "chainId") {
        fields.push(("chainId".into(), chain_id.clone()));
    }
    for field in ["depositoryAddress", "entityRegistryAddress"] {
        if let Some(CanonicalValue::String(address)) = canonical_field(value, field)
            && !address.is_empty()
        {
            fields.push((
                field.into(),
                CanonicalValue::String(address.to_ascii_lowercase()),
            ));
        }
    }
    Some(CanonicalValue::Object(fields))
}

fn profile_swap_taker_fee_bps(hub_config: Option<&CanonicalValue>) -> Result<Option<u16>, String> {
    let Some(config) = hub_config else {
        return Ok(None);
    };
    let value = canonical_field(config, "swapTakerFeeBps")
        .ok_or_else(|| "RRS_RUNTIME_PROFILE_SWAP_TAKER_FEE_MISSING".to_string())?;
    let CanonicalValue::Number(value) = value else {
        return Err("RRS_RUNTIME_PROFILE_SWAP_TAKER_FEE_TYPE".into());
    };
    value
        .as_str()
        .parse::<u16>()
        .ok()
        .filter(|fee| *fee <= 10_000)
        .map(Some)
        .ok_or_else(|| "RRS_RUNTIME_PROFILE_SWAP_TAKER_FEE_RANGE".to_string())
}

// These are the only fields covered by the Entity Profile signature. In
// particular, the route timestamp and Runtime transport identity are never
// inputs to a certified Entity transition.
fn descriptor_metadata(
    entity: &EntityStateSlice,
    authority: &xln_rscore_entity_kernel::EntityConsensusConfig,
    routing_fee_ppm: u32,
    routing_base_fee: &BigInt,
) -> Result<CanonicalValue, String> {
    let jurisdiction = profile_jurisdiction(authority.jurisdiction.as_ref());
    let swap_taker_fee_bps = profile_swap_taker_fee_bps(entity.hub_rebalance_config.as_ref())?;
    let hub = entity.hub_rebalance_config.as_ref();
    let setting = |name| hub.and_then(|config| canonical_field(config, name));
    let routing_fee = setting("routingFeePPM")
        .cloned()
        .unwrap_or_else(|| CanonicalValue::Number(CanonicalNumber::from_u32(routing_fee_ppm)));
    let base_fee = setting("baseFee")
        .cloned()
        .unwrap_or_else(|| CanonicalValue::BigInt(routing_base_fee.clone()));
    let mut metadata = vec![
        ("isHub".into(), CanonicalValue::Bool(entity.profile.is_hub)),
        ("routingFeePPM".into(), routing_fee),
        ("baseFee".into(), base_fee),
    ];
    if let Some(kind) = &entity.profile.entity_kind {
        metadata.push(("entityKind".into(), CanonicalValue::String(kind.clone())));
    }
    if !entity.profile.sectors.is_empty() {
        metadata.push((
            "sectors".into(),
            CanonicalValue::Array(
                entity
                    .profile
                    .sectors
                    .iter()
                    .cloned()
                    .map(CanonicalValue::String)
                    .collect(),
            ),
        ));
    }
    if let Some(jurisdiction) = jurisdiction {
        metadata.push(("jurisdiction".into(), jurisdiction));
    }
    if let Some(fee) = swap_taker_fee_bps {
        metadata.push((
            "swapTakerFeeBps".into(),
            CanonicalValue::Number(CanonicalNumber::from_u16(fee)),
        ));
    }
    if entity.profile.is_hub && hub.is_some() {
        if let Some(CanonicalValue::String(name)) = setting("hubName")
            && !name.is_empty()
        {
            metadata.push(("hubName".into(), CanonicalValue::String(name.clone())));
        }
        if let Some(version) = setting("policyVersion") {
            metadata.push(("policyVersion".into(), version.clone()));
        }
        for field in [
            "rebalanceBaseFee",
            "rebalanceLiquidityFeeBps",
            "rebalanceGasFee",
        ] {
            let amount = match setting(field) {
                Some(CanonicalValue::BigInt(amount)) => amount.to_string(),
                None if field == "rebalanceBaseFee" => continue,
                None if field == "rebalanceGasFee" => "0".into(),
                _ => return Err(format!("RRS_RUNTIME_PROFILE_AMOUNT:{field}")),
            };
            metadata.push((field.into(), CanonicalValue::String(amount)));
        }
        let timeout = setting("rebalanceTimeoutMs")
            .cloned()
            .unwrap_or_else(|| CanonicalValue::Number(CanonicalNumber::from_u32(600_000)));
        metadata.push(("rebalanceTimeoutMs".into(), timeout));
    }
    Ok(CanonicalValue::Object(metadata))
}

struct ProfileDescriptor {
    digest: [u8; 32],
    accounts: Value,
    public_accounts: Value,
}

fn profile_descriptor(
    entity: &EntityStateSlice,
    metadata: CanonicalValue,
    account_rows: Vec<(AccountId, CanonicalValue)>,
) -> Result<ProfileDescriptor, String> {
    let mut descriptor = CanonicalValue::Object(vec![
        (
            "entityId".into(),
            CanonicalValue::String(entity.entity_id.to_ascii_lowercase()),
        ),
        (
            "entityEncryptionPublicKey".into(),
            CanonicalValue::String(bytes_hex(&entity.entity_encryption_public_key)),
        ),
        (
            "name".into(),
            CanonicalValue::String(entity.profile.name.trim().to_owned()),
        ),
        (
            "avatar".into(),
            CanonicalValue::String(entity.profile.avatar.clone()),
        ),
        (
            "bio".into(),
            CanonicalValue::String(entity.profile.bio.clone()),
        ),
        (
            "website".into(),
            CanonicalValue::String(entity.profile.website.clone()),
        ),
        ("publicAccounts".into(), CanonicalValue::Array(Vec::new())),
        ("accounts".into(), CanonicalValue::Array(Vec::new())),
        ("metadata".into(), metadata),
    ]);
    let (accounts, public_accounts) =
        crate::signed_profile_accounts::apply_accounts(&mut descriptor, account_rows)?;
    let descriptor_bytes = encode_canonical_consensus_bytes(&descriptor)
        .map_err(|error| format!("RRS_RUNTIME_PROFILE_ENCODE:{error}"))?;
    Ok(ProfileDescriptor {
        digest: keccak(&descriptor_bytes),
        accounts,
        public_accounts,
    })
}

pub(crate) fn committed_profile_hash(
    entity: &EntityStateSlice,
    authority: &EntityFrameAuthority,
    accounts: &mut ResidentConsensusEngine,
) -> Result<[u8; 32], String> {
    let metadata = descriptor_metadata(entity, &authority.config, 1, &BigInt::from(0))?;
    let ids = if accounts.active_public_pinned_accounts().is_empty() {
        Vec::new()
    } else {
        accounts
            .active_public_pinned_accounts()
            .iter()
            .copied()
            .filter(|id| {
                entity
                    .known_accounts
                    .contains(&format!("0x{}", hex::encode(id.as_bytes())))
            })
            .collect()
    };
    let rows = if ids.is_empty() {
        Vec::new()
    } else {
        accounts
            .read_account_views(ids, crate::signed_profile_accounts::project_account)
            .map_err(|err| format!("RRS_RUNTIME_PROFILE_ACCOUNTS:{err}"))?
    };
    #[cfg(debug_assertions)]
    {
        let full_ids = crate::signed_profile_accounts::entity_account_ids(entity)?;
        let full_rows = accounts
            .read_account_views(full_ids, crate::signed_profile_accounts::project_account)
            .map_err(|err| format!("RRS_RUNTIME_PROFILE_ACCOUNTS:{err}"))?;
        let expected = profile_descriptor(entity, metadata.clone(), full_rows)?.digest;
        let actual = profile_descriptor(entity, metadata, rows)?.digest;
        assert_eq!(actual, expected, "RSCORE_PUBLIC_PINNED_PROJECTION_DIVERGED");
        Ok(actual)
    }
    #[cfg(not(debug_assertions))]
    Ok(profile_descriptor(entity, metadata, rows)?.digest)
}

/// Matches isSelfBoardAuthorityTransitionFrame. A J-only registration or
/// activation can certify this Entity's configured board for the first time
/// without an explicit handover transaction.
pub(crate) fn profile_authority_changed(
    txs: &[CanonicalEntityTx],
    owner: &[u8; 32],
    before: &EntityStateSlice,
    after: &EntityStateSlice,
    authority: &EntityFrameAuthority,
) -> Result<bool, crate::RuntimeMachineError> {
    if txs.iter().any(|tx| tx.kind == EntityTxKind::BoardHandover) {
        return Ok(true);
    }
    if txs.is_empty() || txs.iter().any(|tx| tx.kind != EntityTxKind::JEvent) {
        return Ok(false);
    }
    let board = |state: &EntityStateSlice| {
        state
            .certified_board_state
            .as_ref()?
            .resolve(owner)
            .map(|row| row.board_hash)
    };
    let Some(target) = board(after) else {
        return Ok(false);
    };
    if target == *owner || board(before) == Some(target) {
        return Ok(false);
    }
    Ok(current_entity_command_board_hash(authority, "")? == bytes_hex(&target))
}

pub(crate) fn changed_profile_hash_to_sign(
    previous: Option<[u8; 32]>,
    current: [u8; 32],
    handover: bool,
) -> Option<HashToSign> {
    if !handover && previous == Some(current) {
        return None;
    }
    let hash = bytes_hex(&current);
    Some(HashToSign {
        context: format!("profile:{hash}"),
        hash,
        kind: HashType::Profile,
    })
}

pub fn signed_entity_profile(
    entity_state: &RuntimeEntityState,
    entity_replica: &RuntimeEntityReplica,
    last_updated: u64,
    transport: &ProfileTransportIdentity,
    routing_fee_ppm: u32,
    routing_base_fee: &num_bigint::BigInt,
    account_rows: Vec<(xln_rscore_batch::AccountId, CanonicalValue)>,
) -> Result<Value, String> {
    let entity = &entity_state.entity;
    let authority = &entity_replica.entity_consensus.state.authority.config;
    let metadata = descriptor_metadata(entity, authority, routing_fee_ppm, routing_base_fee)?;
    let mut profile_metadata = crate::tagged_json_from_canonical_value(&metadata)
        .map_err(|error| format!("RRS_RUNTIME_PROFILE_METADATA:{error}"))?;
    let ProfileDescriptor {
        digest: profile_digest,
        accounts,
        public_accounts,
    } = profile_descriptor(entity, metadata, account_rows)?;
    let last_updated = last_updated.max(1);
    let runtime_id = &transport.runtime_id;
    let runtime_encryption_public_key = &transport.runtime_encryption_public_key;
    let ws_url = &transport.ws_url;
    let route = serde_json::json!({
        "domain": "xln-profile-runtime-route-v1",
        "profileHash": bytes_hex(&profile_digest),
        "entityId": entity.entity_id,
        "runtimeId": runtime_id,
        "runtimeEncPubKey": runtime_encryption_public_key,
        "lastUpdated": last_updated,
        "wsUrl": ws_url,
        "relays": [],
        "mirrors": [],
    });
    let route_bytes = serde_json::to_vec(&route)
        .map_err(|error| format!("RRS_RUNTIME_PROFILE_ROUTE_JSON:{error}"))?;
    let (hanko, route_signature) = entity_replica
        .entity_signer
        .sign_public_projection(&profile_digest, &keccak(&route_bytes))
        .map_err(|error| format!("RRS_RUNTIME_PROFILE_SIGN:{error}"))?;
    profile_metadata["profileHanko"] = Value::String(bytes_hex(&hanko));
    Ok(serde_json::json!({
        "entityId": entity.entity_id,
        "entityEncryptionPublicKey": bytes_hex(&entity.entity_encryption_public_key),
        "name": entity.profile.name.trim(),
        "avatar": entity.profile.avatar,
        "bio": entity.profile.bio,
        "website": entity.profile.website,
        "lastUpdated": last_updated,
        "runtimeId": runtime_id,
        "runtimeEncPubKey": runtime_encryption_public_key,
        "runtimeSignature": bytes_hex(&route_signature),
        "publicAccounts": public_accounts,
        "wsUrl": ws_url,
        "relays": [],
        "metadata": profile_metadata,
        "accounts": accounts,
    }))
}
