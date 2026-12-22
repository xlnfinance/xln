use sha2::{Digest as _, Sha256};
use sha3::Keccak256;
use thiserror::Error;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;
use xln_rscore_protocol::{
    CanonicalNumber, CanonicalValue, ConsensusMessagePackError, encode_canonical_consensus_bytes,
};

const STORAGE_MSGPACK_MAGIC: u8 = 0x03;
const POST_STATE_DOMAIN: &str = "xln.storage.postState";
const REPLICA_META_DOMAIN: &str = "xln.storage.replicaMeta.v1";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimeComponentDigest {
    pub key: String,
    pub value_hash: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimePostStateCommitment {
    pub height: u64,
    pub timestamp: u64,
    pub replica_meta_digest: String,
    pub runtime_component_digests: Vec<RuntimeComponentDigest>,
    pub runtime_output_count: u64,
    pub runtime_outputs_digest: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StorageReplicaMetaEntry {
    pub key: Vec<u8>,
    pub value: Vec<u8>,
}

/// One certified Entity root named by a Runtime frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalRuntimeEntityHash {
    pub entity_id: [u8; 32],
    pub hash: [u8; 32],
    pub cell_count: u64,
}

#[derive(Debug, Error)]
pub enum RuntimeCommitmentError {
    #[error(transparent)]
    Encoding(#[from] ConsensusMessagePackError),
    #[error("RUNTIME_STORAGE_NUMBER_UNSAFE:field={field}:value={value}")]
    UnsafeNumber { field: &'static str, value: u64 },
    #[error("RUNTIME_CANONICAL_JSON_ENCODE_FAILED:{0}")]
    JsonEncode(#[from] serde_json::Error),
}

fn text(value: impl Into<String>) -> CanonicalValue {
    CanonicalValue::String(value.into())
}

fn number(field: &'static str, value: u64) -> Result<CanonicalValue, RuntimeCommitmentError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| RuntimeCommitmentError::UnsafeNumber { field, value })
}

fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
    CanonicalValue::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect(),
    )
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// Exact Rust implementation of `computeCanonicalRuntimeStateHash`.
///
/// The Runtime hash deliberately commits only the bounded Entity roots plus
/// frame height and timestamp. Durable Runtime-machine components remain
/// committed every frame by `postStateHash`; the full machine graph is built
/// only at a materialized checkpoint.
pub fn compute_canonical_runtime_state_hash(
    height: u64,
    timestamp: u64,
    entity_hashes: &[CanonicalRuntimeEntityHash],
) -> Result<[u8; 32], RuntimeCommitmentError> {
    number("height", height)?;
    number("timestamp", timestamp)?;
    let mut entities = entity_hashes.iter().collect::<Vec<_>>();
    entities.sort_by_key(|entry| entry.entity_id);
    let rows = entities
        .into_iter()
        .map(|entry| {
            number("cellCount", entry.cell_count)?;
            Ok(format!(
                r#"{{"entityId":"{}","hash":"{}","cellCount":{}}}"#,
                hex(&entry.entity_id),
                hex(&entry.hash),
                entry.cell_count,
            ))
        })
        .collect::<Result<Vec<_>, RuntimeCommitmentError>>()?
        .join(",");
    let preimage = format!(
        r#"{{"kind":"xln.storage.canonicalRuntimeHash.v2","height":{height},"timestamp":{timestamp},"entities":[{rows}]}}"#
    );
    Ok(Keccak256::digest(preimage.as_bytes()).into())
}

/// Storage hashes include the canonical codec discriminator byte. Consensus
/// hashes use the same record-aware MessagePack body without that byte.
pub fn encode_storage_payload(value: &CanonicalValue) -> Result<Vec<u8>, RuntimeCommitmentError> {
    let body = encode_canonical_consensus_bytes(value)?;
    let mut encoded = Vec::with_capacity(body.len() + 1);
    encoded.push(STORAGE_MSGPACK_MAGIC);
    encoded.extend_from_slice(&body);
    Ok(encoded)
}

pub fn compute_runtime_component_digest(
    value: &CanonicalValue,
) -> Result<String, RuntimeCommitmentError> {
    Ok(sha256_hex(&encode_storage_payload(value)?))
}

pub fn compute_storage_post_state_hash(
    input: &RuntimePostStateCommitment,
) -> Result<String, RuntimeCommitmentError> {
    let component_rows = input
        .runtime_component_digests
        .iter()
        .map(|entry| {
            object(vec![
                ("key", text(&entry.key)),
                ("valueHash", text(&entry.value_hash)),
            ])
        })
        .collect();
    let value = object(vec![
        ("kind", text(POST_STATE_DOMAIN)),
        ("height", number("height", input.height)?),
        ("timestamp", number("timestamp", input.timestamp)?),
        ("replicaMetaDigest", text(&input.replica_meta_digest)),
        (
            "runtimeComponentDigests",
            CanonicalValue::Array(component_rows),
        ),
        (
            "runtimeOutputCount",
            number("runtimeOutputCount", input.runtime_output_count)?,
        ),
        ("runtimeOutputsDigest", text(&input.runtime_outputs_digest)),
    ]);
    Ok(sha256_hex(&encode_storage_payload(&value)?))
}

pub fn compute_storage_replica_meta_digest(
    entries: &[StorageReplicaMetaEntry],
) -> Result<String, RuntimeCommitmentError> {
    let mut rows = entries
        .iter()
        .map(|entry| (hex(&entry.key), sha256_hex(&entry.value)))
        .collect::<Vec<_>>();
    rows.sort_unstable();
    let rows = rows
        .into_iter()
        .map(|(key, value_hash)| object(vec![("key", text(key)), ("valueHash", text(value_hash))]))
        .collect();
    let value = object(vec![
        ("kind", text(REPLICA_META_DOMAIN)),
        ("entries", CanonicalValue::Array(rows)),
    ]);
    Ok(sha256_hex(&encode_storage_payload(&value)?))
}

#[cfg(test)]
mod tests {
    use xln_rscore_protocol::hex_util::decode_canonical_hex_array;

    use super::*;

    fn repeated(byte: &str) -> String {
        format!("0x{}", byte.repeat(32))
    }

    /// Recorded TypeScript checkpoints: a cross-chain pair, a TRON Runtime that
    /// imported only its jurisdiction, and an empty state.
    #[test]
    fn canonical_runtime_state_hash_matches_typescript() {
        let root = |height, timestamp, entities: &[CanonicalRuntimeEntityHash]| {
            hex(&compute_canonical_runtime_state_hash(height, timestamp, entities).unwrap())
        };
        let entity = |entity_id: &str, hash: &str| CanonicalRuntimeEntityHash {
            entity_id: decode_canonical_hex_array(entity_id).unwrap(),
            hash: decode_canonical_hex_array(hash).unwrap(),
            cell_count: 1,
        };
        let pair = [
            entity(
                "0xf9f90e03903d6799aa09180adde108405afc545407c13032a9cd06577ea5b6b8",
                "0xf6cebdf3336dce81ecdca6cf82b7fb9a505cd4e184c8ac3220bae8b77e82b2ec",
            ),
            entity(
                "0xea62f299eab5d7eaa2d863cab432a228e1d119a8ee44d495423d46d496769728",
                "0xf76c7ae7de7928f1ec4eab6d6f05f9d5f27358725c591e84f34c62f879673218",
            ),
        ];
        let expected = "0x8ee0687144f8402e4544f7b40581e748c68cb528af1d10264180ae26777f4304";
        assert_eq!(root(22, 1_788_569_031_627, &pair), expected);
        assert_ne!(root(22, 1_788_569_031_627, &pair[..1]), expected);
        assert_eq!(
            root(1, 1_791_406_735_110, &[]),
            "0x41ec607e267c0f496f3be298256d77877f3a05b4b6044912b49455328c48a5e9"
        );
        assert_eq!(
            root(1, 2, &[]),
            "0x4965a2bce9f2c9a797102e9728575d6e1fc1dfa669614328455ca43f4a191786"
        );
    }

    #[test]
    fn storage_post_state_bytes_match_typescript_msgpackr() {
        let input = RuntimePostStateCommitment {
            height: 55,
            timestamp: 1_787_579_799_935,
            replica_meta_digest: repeated("11"),
            runtime_component_digests: vec![
                RuntimeComponentDigest {
                    key: "jReplicas".into(),
                    value_hash: repeated("22"),
                },
                RuntimeComponentDigest {
                    key: "runtimeId".into(),
                    value_hash: repeated("33"),
                },
                RuntimeComponentDigest {
                    key: "runtimeInput".into(),
                    value_hash: repeated("44"),
                },
            ],
            runtime_output_count: 2,
            runtime_outputs_digest: repeated("55"),
        };
        assert_eq!(
            compute_storage_post_state_hash(&input).expect("post-state hash"),
            "0x2f7c9a1d9756b3b107cb93b82f2e013f34566a817a48c1d5f177bc0307ba700a",
        );
    }

    #[test]
    fn flat_outbox_post_state_bytes_match_typescript() {
        let input = RuntimePostStateCommitment {
            height: 55,
            timestamp: 1_787_579_799_935,
            replica_meta_digest:
                "0xe3ba49b8ccc4723da8e3d315fc0171800a5e50354852a117aca18606ac4b614c".into(),
            runtime_component_digests: vec![
                RuntimeComponentDigest {
                    key: "infrastructure".into(),
                    value_hash:
                        "0x0f70e0321cd92ed06731011949c5da27238ccd7770485119fc7c257980d845ba".into(),
                },
                RuntimeComponentDigest {
                    key: "jReplicas".into(),
                    value_hash:
                        "0x01368ab9f0e93485f449305b88d592fc9e1b1a396d526c26c9c7803a3ba0077a".into(),
                },
                RuntimeComponentDigest {
                    key: "runtimeId".into(),
                    value_hash:
                        "0xeceafa7c547507e4f5d74b447af4c7f7589c8fc1eb523770a0577ec4db6bf5dd".into(),
                },
                RuntimeComponentDigest {
                    key: "runtimeInput".into(),
                    value_hash:
                        "0x7c79fed396265cc14e27c9475e5e5fc02e2b0733ce8d3d1db34a2af117632e22".into(),
                },
            ],
            runtime_output_count: 2,
            runtime_outputs_digest:
                "0xde140f60b20b533061956e2c7dec80877d3c9920ca3e9ee6b791712c00be4f13".into(),
        };
        assert_eq!(
            compute_storage_post_state_hash(&input).expect("frame 55 post-state hash"),
            "0x75a32bf23c92c9e70bd34a39a38f3f7def1dead75e09418ced484995c73b6ca1",
        );
    }
}
