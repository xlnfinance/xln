use super::roots::uint;
use super::*;
use crate::{CertifiedBoardRecord, CertifiedBoardSource, certified_board_stack_key};
use xln_rscore_protocol::{
    JS_MAX_SAFE_INTEGER, encode_canonical_consensus_bytes,
    hex_util::decode_hex_array_ascii as parse_hex,
};

fn fields(value: &V, size: usize) -> Result<()> {
    // Every required key is read below. Duplicate keys are rejected by the
    // canonical encoder, and a different count cannot carry an extra field.
    if !matches!(value, V::Object(rows) if rows.len() == size) {
        return Err(invalid("J_ANCHOR_DATA_FIELDS"));
    }
    Ok(())
}

fn text<'a>(value: &'a V, name: &str) -> Result<&'a str> {
    value
        .text_field(name)
        .ok_or_else(|| invalid(format!("J_ANCHOR_TEXT_INVALID:{name}")))
}

fn byte_field<const N: usize>(value: &V, name: &str) -> Result<[u8; N]> {
    parse_hex(text(value, name)?).ok_or_else(|| invalid(format!("J_ANCHOR_HEX_INVALID:{name}")))
}

fn height(value: &V, name: &str) -> Result<u64> {
    value
        .u64_field(name)
        .filter(|v| *v <= JS_MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid(format!("J_ANCHOR_HEIGHT_INVALID:{name}")))
}

fn amount(value: &V, name: &str) -> Result<U256> {
    match value.field(name) {
        Some(V::BigInt(v)) => uint(v),
        _ => Err(invalid(format!("J_ANCHOR_UINT256_INVALID:{name}"))),
    }
}

fn budget(data: &V) -> Result<()> {
    let payload = V::Object(vec![
        (
            "domain".into(),
            V::String("xln.entity-frame.j-anchor-payload.v1".into()),
        ),
        ("version".into(), number(1, "version")?),
        ("anchor".into(), data.clone()),
    ]);
    let bytes = encode_canonical_consensus_bytes(&payload).map_err(|e| invalid(e.to_string()))?;
    if bytes.len() > 10 * 1024 * 1024 {
        return Err(invalid("J_ANCHOR_APPLY_FRAME_BYTE_LIMIT_EXCEEDED"));
    }
    Ok(())
}

fn record(value: &V) -> Result<CertifiedBoardRecord> {
    fields(value, 9)?;
    Ok(CertifiedBoardRecord {
        stack_key: byte_field(value, "stackKey")?,
        entity_id: byte_field(value, "entityId")?,
        board_hash: byte_field(value, "boardHash")?,
        board_epoch: height(value, "boardEpoch")?,
        previous_board_hash: byte_field(value, "previousBoardHash")?,
        previous_board_valid_until: height(value, "previousBoardValidUntil")?,
        previous_board_hash_2: byte_field(value, "previousBoardHash2")?,
        previous_board_valid_until_2: height(value, "previousBoardValidUntil2")?,
        source: match text(value, "source")? {
            "EntityRegistered" => CertifiedBoardSource::EntityRegistered,
            "FoundationBootstrapped" => CertifiedBoardSource::FoundationBootstrapped,
            "BoardActivated" => CertifiedBoardSource::BoardActivated,
            _ => return Err(invalid("J_ANCHOR_BOARD_SOURCE_INVALID")),
        },
    })
}

fn reserves(values: &V, count: U256) -> Result<BTreeMap<u16, BigInt>> {
    let Some(V::Map(rows)) = values.field("reserves") else {
        return Err(invalid("J_ANCHOR_RESERVES_INVALID"));
    };
    let mut result = BTreeMap::new();
    for (key, value) in rows {
        let (V::Number(key), V::BigInt(value)) = (key, value) else {
            return Err(invalid("J_ANCHOR_RESERVE_INVALID"));
        };
        let id = key
            .as_str()
            .parse::<u16>()
            .map_err(|_| invalid("J_ANCHOR_TOKEN_INVALID"))?;
        if uint(value)?.is_zero() {
            continue;
        }
        if U256::from(id) >= count {
            return Err(invalid("RESERVE_ANCHOR_TOKEN_UNLISTED"));
        }
        if result.insert(id, value.clone()).is_some() {
            return Err(invalid("J_ANCHOR_RESERVE_DUPLICATE"));
        }
    }
    Ok(result)
}

impl Anchor {
    pub(super) fn decode(
        state: &EntityStateSlice,
        authority: &EntityFrameAuthority,
        data: &V,
    ) -> Result<Self> {
        fields(data, 9)?;
        let signer = crate::cross_j::trim_ecmascript(text(data, "from")?).to_lowercase();
        if signer != authority.leader_state.active_validator_id {
            return Err(invalid("J_ANCHOR_NOT_ACTIVE_PROPOSER"));
        }
        let jurisdiction = authority
            .config
            .jurisdiction
            .as_ref()
            .ok_or_else(|| invalid("J_ANCHOR_JURISDICTION_MISSING"))?;
        budget(data)?;
        let chain = height(jurisdiction, "chainId")?;
        let depository = byte_field(jurisdiction, "depositoryAddress")?;
        let jurisdiction_ref = format!("stack:{chain}:{}", hex(&depository));
        let claimed_ref = crate::cross_j::trim_ecmascript(text(data, "jurisdictionRef")?);
        if claimed_ref.to_lowercase() != jurisdiction_ref {
            return Err(invalid("J_ANCHOR_JURISDICTION_MISMATCH"));
        }
        let base = jurisdiction
            .u64_field("entityRegistryDeploymentBlock")
            .filter(|n| *n <= JS_MAX_SAFE_INTEGER)
            .unwrap_or_default()
            .saturating_sub(1);
        if state.j_history_finality.is_none() && state.last_finalized_j_height != base {
            return Err(invalid("J_ANCHOR_STATE_NOT_AT_BASE"));
        }
        if height(data, "baseHeight")? != base {
            return Err(invalid("J_ANCHOR_BASE_MISMATCH"));
        }
        let anchor_height = height(data, "anchorHeight")?;
        if anchor_height <= base {
            return Err(invalid("J_ANCHOR_HEIGHT_INVALID"));
        }
        let values = data
            .field("values")
            .ok_or_else(|| invalid("J_ANCHOR_VALUES_INVALID"))?;
        fields(values, 5)?;
        let token_count = amount(values, "tokenCount")?;
        if token_count.is_zero() {
            return Err(invalid("RESERVE_ANCHOR_TOKEN_COUNT_INVALID"));
        }
        let batch = amount(values, "batchNonce")?;
        if batch > U256::from(JS_MAX_SAFE_INTEGER) {
            return Err(invalid("J_ANCHOR_APPLY_BATCH_NONCE_INVALID"));
        }
        let entity =
            parse_hex(&state.entity_id).ok_or_else(|| invalid("J_ANCHOR_ENTITY_INVALID"))?;
        let action = match values.field("actionNonce") {
            Some(V::Null) => None,
            _ => Some(amount(values, "actionNonce")?),
        };
        if (U256::from_big_endian(&entity) == U256::one()) != action.is_none() {
            return Err(invalid("NONCE_ANCHOR_FOUNDATION_SCOPE"));
        }
        let Some(V::Array(records)) = values.field("boardRecords") else {
            return Err(invalid("J_ANCHOR_BOARD_RECORDS_INVALID"));
        };
        let mut board = CertifiedBoardState::empty(certified_board_stack_key(jurisdiction)?);
        let mut seen_entities = std::collections::BTreeSet::new();
        for item in records {
            let parsed = record(item)?;
            if !seen_entities.insert(parsed.entity_id) {
                return Err(invalid("PROVEN_VALUES_BOARD_ENTITY_DUPLICATE"));
            }
            board.put(parsed)?;
        }
        Ok(Self {
            entity,
            signer,
            chain,
            depository,
            base,
            board,
            token_count,
            action,
            registry: byte_field(jurisdiction, "entityRegistryAddress")?,
            reserves: reserves(values, token_count)?,
            batch: batch.as_u64(),
            signature: byte_field(data, "signature")?,
            claim: JHistoryStorageAnchor {
                jurisdiction_ref,
                anchor_height,
                anchor_block_hash: byte_field(data, "anchorBlockHash")?,
                state_root: byte_field(data, "stateRoot")?,
                proven_values_root: byte_field(data, "provenValuesRoot")?,
            },
        })
    }
}
