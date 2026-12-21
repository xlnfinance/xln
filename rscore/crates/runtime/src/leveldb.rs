//! Direct reader for the canonical xln LevelDB WAL layout.
//!
//! `rusty-leveldb` takes an exclusive database lock and may recover its WAL.
//! The caller must therefore pass an offline database owned by Rust or an
//! operator-created snapshot copy; a live TypeScript Runtime is never opened.

use std::collections::BTreeMap;
use std::path::Path;

use rusty_leveldb::{DB, LdbIterator, Options};
use serde_json::Value;
use thiserror::Error;
use xln_rscore_protocol::hex_util::encode_hex_lower as hex;

use crate::restore::{
    ConcreteCheckpointSource, ConcreteRestoreSourceError, ConcreteWalSource, VerifiedEntityContext,
    VerifiedWalFrame, verify_checkpoint_source,
};
use crate::storage::native::{
    CheckpointGraph, EntityContextPayloadRow, EntityContextPayloadRows, NativeStorageError,
    PathNodeChange, PathNodeKey, RuntimeFrameCommit, RuntimeMachineLeafRow, collapse_owner,
    entity_context_height_prefix, frame_key, parse_entity_context_payload_key,
    validate_runtime_frame,
};
use crate::{StorageMessagePackError, decode_storage_payload};

mod rscore_checkpoint;
mod runtime_output;
pub use rscore_checkpoint::StoredRscoreCheckpoint;

const KEY_HEAD: &[u8] = &[0x20];
#[cfg(test)]
const MAX_RUNTIME_OUTPUT_PAYLOAD_BYTES: usize = 10_000;

type RawDatabaseRow = (Vec<u8>, Vec<u8>);

#[derive(Debug, Error)]
pub enum RuntimeLevelDbError {
    #[error("RUNTIME_LEVELDB_OPEN:{0}")]
    Open(String),
    #[error("RUNTIME_LEVELDB_VALUE_MISSING:{0}")]
    Missing(String),
    #[error("RUNTIME_LEVELDB_BOUNDED_DIGEST:expected={expected}:actual={actual}")]
    Digest { expected: String, actual: String },
    #[error("RUNTIME_LEVELDB_OUTPUT:{0}")]
    Output(String),
    #[error("RUNTIME_LEVELDB_ITERATOR:{0}")]
    Iterator(String),
    #[error(transparent)]
    MachineGraph(#[from] crate::RuntimeMachineGraphError),
    #[error(transparent)]
    MessagePack(#[from] StorageMessagePackError),
    #[error(transparent)]
    ConcreteSource(#[from] ConcreteRestoreSourceError),
    #[error(transparent)]
    NativeStorage(#[from] NativeStorageError),
}

pub struct RuntimeWalReader {
    database: DB,
    /// Outbox index of the last height read from this store.
    output_index: Option<crate::storage::outbox_index::OutputIndex>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RuntimeHeadHeights {
    latest: u64,
    materialized: u64,
    snapshot: u64,
}

impl RuntimeWalReader {
    /// Open an offline/copy-once canonical Runtime WAL.
    pub fn open_owned(path: impl AsRef<Path>) -> Result<Self, RuntimeLevelDbError> {
        let options = Options {
            create_if_missing: false,
            error_if_exists: false,
            paranoid_checks: true,
            ..Options::default()
        };
        DB::open(path, options)
            .map(|database| Self {
                database,
                output_index: None,
            })
            .map_err(|error| RuntimeLevelDbError::Open(error.to_string()))
    }

    pub fn head(&mut self) -> Result<Value, RuntimeLevelDbError> {
        self.required_decoded(KEY_HEAD)
    }

    fn head_heights(&mut self) -> Result<RuntimeHeadHeights, RuntimeLevelDbError> {
        let head = self.head()?;
        let object = head
            .as_object()
            .ok_or_else(|| RuntimeLevelDbError::Output("HEAD_OBJECT".into()))?;
        let required = |field: &'static str, code: &'static str| {
            object
                .get(field)
                .and_then(Value::as_u64)
                .ok_or_else(|| RuntimeLevelDbError::Output(code.into()))
        };
        let heights = RuntimeHeadHeights {
            latest: required("latestHeight", "HEAD_LATEST_HEIGHT")?,
            materialized: required(
                "latestMaterializedHeight",
                "HEAD_LATEST_MATERIALIZED_HEIGHT",
            )?,
            snapshot: required("latestSnapshotHeight", "HEAD_LATEST_SNAPSHOT_HEIGHT")?,
        };
        if heights.materialized > heights.latest || heights.snapshot > heights.latest {
            return Err(RuntimeLevelDbError::Output("HEAD_HEIGHT_ORDER".into()));
        }
        Ok(heights)
    }

    pub fn frame(&mut self, height: u64) -> Result<Value, RuntimeLevelDbError> {
        self.required_bounded(&frame_key(height))
    }

    pub fn runtime_machine(
        &mut self,
        expected_root: &str,
        expected_leaf_count: usize,
    ) -> Result<Value, RuntimeLevelDbError> {
        let leaves = self.runtime_machine_leaf_rows()?;
        crate::rebuild_runtime_machine_graph(leaves, expected_root, expected_leaf_count)
            .map_err(Into::into)
    }

    /// Every 0x16 leaf as `(path, logical value)`. A leaf of 10 KB or more is
    /// a bounded manifest whose 0x11 continuations sort outside this prefix;
    /// the graph root hashes the logical value, never the manifest.
    fn runtime_machine_leaf_rows(&mut self) -> Result<Vec<RawDatabaseRow>, RuntimeLevelDbError> {
        let prefix = [0x16];
        self.prefixed_rows(&prefix)?
            .into_iter()
            .map(|(key, value)| {
                if key.len() <= prefix.len() {
                    return Err(RuntimeLevelDbError::Output(
                        "CHECKPOINT_MACHINE_LEAF_KEY".into(),
                    ));
                }
                let value = self.bounded_bytes_from_owner(&key, value)?;
                Ok((key[prefix.len()..].to_vec(), value))
            })
            .collect()
    }

    /// Read and verify the Runtime-machine graph committed by one WAL frame.
    /// Frames without a materialized/canonical graph return `None`.
    pub fn runtime_machine_for_frame(
        &mut self,
        height: u64,
    ) -> Result<Option<Value>, RuntimeLevelDbError> {
        let frame = self.frame(height)?;
        if height != self.head_heights()?.materialized {
            return Ok(None);
        }
        let Some(root) = frame
            .as_object()
            .and_then(|object| object.get("runtimeMachineRoot"))
        else {
            return Ok(None);
        };
        let root = root
            .as_object()
            .ok_or_else(|| RuntimeLevelDbError::Output("MACHINE_ROOT_OBJECT".into()))?;
        let root_hash = root
            .get("rootHash")
            .and_then(Value::as_str)
            .ok_or_else(|| RuntimeLevelDbError::Output("MACHINE_ROOT_HASH".into()))?;
        let leaf_count = root
            .get("leafCount")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .ok_or_else(|| RuntimeLevelDbError::Output("MACHINE_ROOT_LEAF_COUNT".into()))?;
        self.runtime_machine(root_hash, leaf_count).map(Some)
    }

    /// Load one exact materialized checkpoint from an offline canonical DB.
    ///
    /// Only permanent logical-path state rows enter the source. Generic
    /// bounded-value manifests are collapsed to their authenticated payload;
    /// dedicated Entity/Account field chunks remain separate path rows for
    /// their owning graph decoder. Old hash-addressed state namespaces are a
    /// loud import failure, never a compatibility read.
    pub fn concrete_checkpoint_source(
        &mut self,
        state_reader: &mut RuntimeWalReader,
        height: u64,
    ) -> Result<ConcreteCheckpointSource, RuntimeLevelDbError> {
        let current = self.head_heights()?.materialized;
        if height != current {
            return Err(RuntimeLevelDbError::Output(format!(
                "CHECKPOINT_MACHINE_NOT_CURRENT:requested={height}:current={current}",
            )));
        }
        let frame_key = frame_key(height);
        let frame_bytes = self.required_bounded_bytes(&frame_key)?;
        let frame = decode_storage_payload(&frame_bytes)?;
        let frame = frame
            .as_object()
            .ok_or_else(|| RuntimeLevelDbError::Output("CHECKPOINT_FRAME_OBJECT".into()))?;
        let root = frame
            .get("runtimeMachineRoot")
            .and_then(Value::as_object)
            .ok_or_else(|| RuntimeLevelDbError::Output("CHECKPOINT_MACHINE_ROOT".into()))?;
        let root_hash = root
            .get("rootHash")
            .and_then(Value::as_str)
            .ok_or_else(|| RuntimeLevelDbError::Output("CHECKPOINT_MACHINE_ROOT_HASH".into()))
            .and_then(parse_digest)?;
        let leaf_count = root
            .get("leafCount")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value > 0)
            .ok_or_else(|| RuntimeLevelDbError::Output("CHECKPOINT_MACHINE_LEAF_COUNT".into()))?;

        let runtime_machine_leaves = self.runtime_machine_leaf_rows()?;

        // The disposable current DB owns the materialized TS Entity/Account
        // graph. The synced WAL owns the Rust Account checkpoint (0x17-0x19)
        // and exact EntityReplica envelope (0x26) in the same authoritative
        // frame batch. Join those disjoint path families here; copying either
        // into the other DB would create a second source of truth solely for
        // import. Duplicate keys are accepted only when their decoded bytes
        // are identical.
        let rows = state_reader.checkpoint_state_rows()?;
        let wal_rows = self.checkpoint_wal_owned_rows()?;
        let mut state_rows = BTreeMap::new();
        for (key, owner) in rows {
            let value = if dedicated_field_row(&key) {
                owner
            } else {
                state_reader.bounded_bytes_from_owner(&key, owner)?
            };
            state_rows.insert(key, value);
        }
        for (key, owner) in wal_rows {
            let value = self.bounded_bytes_from_owner(&key, owner)?;
            if let Some(previous) = state_rows.insert(key.clone(), value.clone())
                && previous != value
            {
                return Err(RuntimeLevelDbError::Output(format!(
                    "CHECKPOINT_STATE_SOURCE_DIVERGED:{}",
                    hex(&key),
                )));
            }
        }
        let source = ConcreteCheckpointSource {
            height,
            frame_bytes,
            root_hash,
            leaf_count,
            runtime_machine_leaves,
            state_rows,
        };
        verify_checkpoint_source(&source)?;
        Ok(source)
    }

    /// Read one exact canonical TypeScript WAL frame together with the flat
    /// outbox bytes and every authenticated Entity context it references.
    /// Extra 0x14 rows are rejected: replay must see the same closed context
    /// set that the Runtime frame committed, never whichever rows happen to be
    /// present beside it in LevelDB.
    pub fn concrete_wal_source(
        &mut self,
        height: u64,
    ) -> Result<ConcreteWalSource, RuntimeLevelDbError> {
        let raw = self.raw_concrete_wal_rows(height)?;
        concrete_wal_source_from_raw(raw)
    }

    /// Every LevelDB row one Runtime WAL frame needs, read without frame
    /// parse, hash or digest work; only the small outbox index is decoded. `concrete_wal_source_from_raw` runs the exact
    /// verification `concrete_wal_source` always ran, so a caller may move
    /// that CPU-heavy half onto a decode thread while this reader stays on
    /// its own thread.
    pub fn raw_concrete_wal_rows(
        &mut self,
        height: u64,
    ) -> Result<RawConcreteWalRows, RuntimeLevelDbError> {
        let frame_bytes = self.required_bounded_bytes(&frame_key(height))?;
        let context_rows = self.entity_context_rows_reassembled(height)?;
        let output_rows = self.runtime_output_rows(height)?;
        Ok(RawConcreteWalRows {
            height,
            frame_bytes,
            context_rows,
            output_rows,
        })
    }

    /// Read one complete canonical TypeScript checkpoint into the exact native
    /// import value. No state digest or transport row is re-created: the
    /// original RuntimeFrame, flat outbox, 0x14 contexts, permanent path rows
    /// and 0x16 leaves are all preserved byte-for-byte and revalidated by
    /// `NativeRuntimeStore::import_checkpoint` before its one synced write.
    pub fn native_checkpoint_import_frame(
        &mut self,
        state_reader: &mut RuntimeWalReader,
        height: u64,
    ) -> Result<RuntimeFrameCommit, RuntimeLevelDbError> {
        let source = self.concrete_checkpoint_source(state_reader, height)?;
        self.native_checkpoint_import_from_source(source)
    }

    /// Import the exact frozen common-bootstrap graph carried by an offline
    /// parity artifact. The caller already decoded the same
    /// `ConcreteCheckpointSource`; this avoids re-reading mutable live rows.
    pub fn native_checkpoint_import_from_source(
        &mut self,
        source: ConcreteCheckpointSource,
    ) -> Result<RuntimeFrameCommit, RuntimeLevelDbError> {
        let height = source.height;
        let validated =
            validate_runtime_frame(&source.frame_bytes).map_err(NativeStorageError::FrameCodec)?;
        let state_root = validated
            .canonical_state_hash
            .ok_or_else(|| RuntimeLevelDbError::Output("CHECKPOINT_CANONICAL_STATE_ROOT".into()))?;
        let outputs = self.runtime_output_bytes(
            height,
            validated.output_count,
            &format!("0x{}", hex(&validated.output_digest)),
        )?;
        let entity_contexts = self.native_entity_context_rows(height)?;
        let node_changes = source
            .state_rows
            .into_iter()
            .map(|(key, value)| {
                Ok(PathNodeChange {
                    key: PathNodeKey::new(key)?,
                    value: Some(value),
                })
            })
            .collect::<Result<Vec<_>, NativeStorageError>>()?;
        let runtime_machine_leaves = source
            .runtime_machine_leaves
            .into_iter()
            .map(|(path_bytes, value_bytes)| RuntimeMachineLeafRow {
                path_bytes,
                value_bytes,
            })
            .collect();
        Ok(RuntimeFrameCommit {
            height,
            frame_bytes: source.frame_bytes,
            outputs,
            entity_contexts,
            checkpoint: Some(CheckpointGraph {
                state_root,
                full: true,
                node_changes,
                runtime_machine_leaves,
            }),
        })
    }

    fn native_entity_context_rows(
        &mut self,
        height: u64,
    ) -> Result<EntityContextPayloadRows, RuntimeLevelDbError> {
        let rows = self.entity_context_rows_reassembled(height)?;
        entity_context_rows_from_raw(height, &rows)
    }

    /// Raw 0x14 rows of one Runtime height. Any row of 10 KB or more is a
    /// bounded value (TS writes every row through the same layout as the
    /// frame record): a peer sizes Profile and HTLC-envelope leaves and the
    /// manifest grows with the frame. Its 0x11 continuations sort outside this
    /// height prefix; reassemble here so every consumer sees the logical bytes
    /// its digest binds.
    fn entity_context_rows_reassembled(
        &mut self,
        height: u64,
    ) -> Result<Vec<RawDatabaseRow>, RuntimeLevelDbError> {
        let prefix =
            entity_context_height_prefix(height).map_err(NativeStorageError::EntityContext)?;
        let mut rows = Vec::new();
        for (key, value) in self.prefixed_rows(&prefix)? {
            parse_entity_context_payload_key(&key).map_err(NativeStorageError::EntityContext)?;
            let value = self.bounded_bytes_from_owner(&key, value)?;
            rows.push((key, value));
        }
        Ok(rows)
    }

    fn prefixed_rows(&mut self, prefix: &[u8]) -> Result<Vec<RawDatabaseRow>, RuntimeLevelDbError> {
        let mut iterator = self
            .database
            .new_iter()
            .map_err(|error| RuntimeLevelDbError::Iterator(error.to_string()))?;
        iterator.seek(prefix);
        let mut rows = Vec::new();
        while let Some((key, value)) = iterator.current() {
            if !key.starts_with(prefix) {
                break;
            }
            rows.push((key.to_vec(), value.to_vec()));
            if !iterator.advance() {
                break;
            }
        }
        Ok(rows)
    }

    fn checkpoint_state_rows(&mut self) -> Result<Vec<RawDatabaseRow>, RuntimeLevelDbError> {
        let mut iterator = self
            .database
            .new_iter()
            .map_err(|error| RuntimeLevelDbError::Iterator(error.to_string()))?;
        iterator.seek(&[0x17]);
        let mut rows = Vec::new();
        let mut owners = std::collections::BTreeSet::new();
        while let Some((key, value)) = iterator.current() {
            let Some(tag) = key.first().copied() else {
                return Err(RuntimeLevelDbError::Output(
                    "CHECKPOINT_STATE_KEY_EMPTY".into(),
                ));
            };
            if tag > 0x38 {
                break;
            }
            if checkpoint_state_tag(tag) {
                validate_checkpoint_state_key(&key)?;
                let owner = key
                    .get(1..33)
                    .and_then(|value| <[u8; 32]>::try_from(value).ok())
                    .ok_or_else(|| RuntimeLevelDbError::Output("CHECKPOINT_STATE_OWNER".into()))?;
                owners.insert(owner);
                rows.push((key.to_vec(), value.to_vec()));
            } else if !checkpoint_non_state_tag(tag) {
                return Err(RuntimeLevelDbError::Output(format!(
                    "CHECKPOINT_STATE_TAG_NONCANONICAL:{tag:#04x}",
                )));
            }
            if !iterator.advance() {
                break;
            }
        }
        if owners.len() != 1 {
            return Err(RuntimeLevelDbError::Output(format!(
                "CHECKPOINT_STATE_OWNER_COUNT:{}",
                owners.len(),
            )));
        }
        Ok(rows)
    }

    fn checkpoint_wal_owned_rows(&mut self) -> Result<Vec<RawDatabaseRow>, RuntimeLevelDbError> {
        let mut rows = Vec::new();
        for tag in [0x17_u8, 0x18, 0x19, 0x26] {
            for (key, value) in self.prefixed_rows(&[tag])? {
                validate_checkpoint_state_key(&key)?;
                rows.push((key, value));
            }
        }
        Ok(rows)
    }

    fn required_decoded(&mut self, key: &[u8]) -> Result<Value, RuntimeLevelDbError> {
        let bytes = self.required_raw(key)?;
        decode_storage_payload(&bytes).map_err(Into::into)
    }

    fn required_bounded_bytes(&mut self, key: &[u8]) -> Result<Vec<u8>, RuntimeLevelDbError> {
        let owner = self.required_raw(key)?;
        self.bounded_bytes_from_owner(key, owner)
    }

    fn bounded_bytes_from_owner(
        &mut self,
        key: &[u8],
        owner: Vec<u8>,
    ) -> Result<Vec<u8>, RuntimeLevelDbError> {
        collapse_owner(&mut self.database, key, owner).map_err(Into::into)
    }

    fn bounded_bytes_or_none(
        &mut self,
        key: &[u8],
    ) -> Result<Option<Vec<u8>>, RuntimeLevelDbError> {
        match self.database.get(key).map(|value| value.to_vec()) {
            Some(owner) => self.bounded_bytes_from_owner(key, owner).map(Some),
            None => Ok(None),
        }
    }

    fn required_bounded(&mut self, key: &[u8]) -> Result<Value, RuntimeLevelDbError> {
        decode_storage_payload(&self.required_bounded_bytes(key)?).map_err(Into::into)
    }

    fn required_raw(&mut self, key: &[u8]) -> Result<Vec<u8>, RuntimeLevelDbError> {
        self.database
            .get(key)
            .map(|value| value.to_vec())
            .ok_or_else(|| RuntimeLevelDbError::Missing(hex(key)))
    }
}

const CHECKPOINT_STATE_TAGS: &[u8] = &[
    0x17, 0x18, 0x19, 0x21, 0x22, 0x23, 0x24, 0x26, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x30, 0x36,
    0x37, 0x38,
];

fn checkpoint_state_tag(tag: u8) -> bool {
    CHECKPOINT_STATE_TAGS.contains(&tag)
}

fn checkpoint_non_state_tag(tag: u8) -> bool {
    // 0x20 is HEAD. 0x31-0x35 are height-scoped historical snapshot rows;
    // neither belongs to the permanent live checkpoint graph.
    tag == 0x20 || (0x31..=0x35).contains(&tag)
}

fn validate_checkpoint_state_key(key: &[u8]) -> Result<(), RuntimeLevelDbError> {
    if crate::storage::native::valid_path_key(key) {
        Ok(())
    } else {
        Err(RuntimeLevelDbError::Output(format!(
            "CHECKPOINT_STATE_KEY_NONCANONICAL:{}",
            hex(key),
        )))
    }
}

fn dedicated_field_row(key: &[u8]) -> bool {
    matches!(key.first(), Some(0x24 | 0x36))
}

/// Every LevelDB row one Runtime WAL frame needs, still raw bytes. Produced
/// by `RuntimeWalReader::raw_concrete_wal_rows`; consumed (and fully
/// verified) by `concrete_wal_source_from_raw`, possibly on another thread.
pub struct RawConcreteWalRows {
    height: u64,
    frame_bytes: Vec<u8>,
    context_rows: Vec<RawDatabaseRow>,
    output_rows: Vec<Vec<u8>>,
}

impl RawConcreteWalRows {
    pub fn height(&self) -> u64 {
        self.height
    }

    /// Raw flat-outbox payloads in row order, without frame verification.
    /// Only for reads that are configuration, not an execution oracle (route
    /// discovery); every replayed frame is still fully verified by
    /// `concrete_wal_source_from_raw` before it is applied.
    pub fn output_rows(&self) -> &[Vec<u8>] {
        &self.output_rows
    }
}

fn entity_context_rows_from_raw(
    height: u64,
    rows: &[RawDatabaseRow],
) -> Result<EntityContextPayloadRows, RuntimeLevelDbError> {
    let rows = rows
        .iter()
        .map(|(key, value)| {
            let (row_height, replica_id, kind, index) =
                parse_entity_context_payload_key(key).map_err(NativeStorageError::EntityContext)?;
            if row_height != height {
                return Err(NativeStorageError::EntityContext(
                    crate::storage::native::EntityContextPayloadError::Key,
                ));
            }
            EntityContextPayloadRow::new(replica_id, kind, index, value.clone())
                .map_err(NativeStorageError::EntityContext)
        })
        .collect::<Result<Vec<_>, NativeStorageError>>()?;
    EntityContextPayloadRows::validate(rows)
        .map_err(NativeStorageError::EntityContext)
        .map_err(Into::into)
}

/// The exact verification `concrete_wal_source` has always run — frame
/// parse+hash validation, context set equality, digest-verified context
/// assembly and the outbox digest fold — over rows already read from
/// LevelDB. Pure CPU: safe to run on a decode thread.
pub fn concrete_wal_source_from_raw(
    raw: RawConcreteWalRows,
) -> Result<ConcreteWalSource, RuntimeLevelDbError> {
    let RawConcreteWalRows {
        height,
        frame_bytes,
        context_rows,
        output_rows,
    } = raw;
    let verified = VerifiedWalFrame::new(height, frame_bytes)?;
    let expected_contexts = verified.context_refs().clone();

    let stored_contexts = entity_context_rows_from_raw(height, &context_rows)?;
    let stored_refs = stored_contexts
        .frame_refs()
        .iter()
        .cloned()
        .collect::<BTreeMap<_, _>>();
    if stored_refs != expected_contexts {
        return Err(RuntimeLevelDbError::Output(format!(
            "WAL_CONTEXT_SET:expected={:?}:actual={:?}",
            expected_contexts.keys().collect::<Vec<_>>(),
            stored_refs.keys().collect::<Vec<_>>(),
        )));
    }

    let entity_contexts = stored_contexts
        .rebuild_contexts()
        .map_err(NativeStorageError::EntityContext)?
        .into_iter()
        .map(|(replica_id, value)| {
            let commitment = expected_contexts[&replica_id];
            (replica_id, VerifiedEntityContext { commitment, value })
        })
        .collect();
    let outputs = runtime_output::verified_output_bytes(
        verified.validated().output_count,
        &format!("0x{}", hex(&verified.validated().output_digest)),
        output_rows,
    )?;
    verified
        .into_source(entity_contexts, outputs)
        .map_err(Into::into)
}

fn parse_digest(value: &str) -> Result<[u8; 32], RuntimeLevelDbError> {
    xln_rscore_protocol::hex_util::decode_hex_array_ascii::<32>(value)
        .ok_or_else(|| RuntimeLevelDbError::Output("DIGEST".into()))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use sha2::{Digest as _, Sha256};

    use super::*;
    use crate::storage::native::{CHUNK_PAYLOAD_BYTES, EntityContextPayloadKind, chunk_key};
    use xln_rscore_protocol::{CanonicalValue, PersistentRadixMap};

    static TEST_DIRECTORY: AtomicU64 = AtomicU64::new(0);

    const ENTITY: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const SIGNER: &str = "0x2222222222222222222222222222222222222222";

    #[derive(Clone, Copy)]
    enum WalCorruption {
        None,
        MissingContextPage,
        WrongOutboxDigest,
        /// One outbox row of 10 KB or more: a bounded-value manifest plus 0x11 chunk rows, exactly as TS writes it.
        BoundedOutputRow,
        /// A ~20 KB gossip Profile leaf: manifest plus 0x11 chunk rows, exactly as TS writes it.
        ChunkedContextLeaf,
        ForeignContext,
    }

    fn temporary_path(label: &str) -> std::path::PathBuf {
        let serial = TEST_DIRECTORY.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "xln-rscore-reader-{label}-{}-{serial}",
            std::process::id(),
        ))
    }

    type CheckpointFixture = (
        RuntimeWalReader,
        RuntimeWalReader,
        std::path::PathBuf,
        std::path::PathBuf,
    );

    fn machine_leaf(path: &CanonicalValue, value: CanonicalValue) -> (Vec<u8>, Vec<u8>) {
        (
            crate::encode_storage_payload(path).expect("machine key"),
            crate::encode_storage_payload(&value).expect("machine value"),
        )
    }

    fn root_machine_leaf() -> (Vec<u8>, Vec<u8>) {
        machine_leaf(
            &CanonicalValue::Array(Vec::new()),
            CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("container".into())),
                ("container".into(), CanonicalValue::String("object".into())),
            ]),
        )
    }

    fn checkpoint_reader(extra_state_key: Option<Vec<u8>>) -> CheckpointFixture {
        checkpoint_reader_with_machine(extra_state_key, vec![root_machine_leaf()])
    }

    /// TS physical layout: each 0x16 leaf goes through the bounded writer, so
    /// a leaf of 10 KB or more is a manifest plus 0x11 continuation rows.
    fn checkpoint_reader_with_machine(
        extra_state_key: Option<Vec<u8>>,
        machine_leaves: Vec<(Vec<u8>, Vec<u8>)>,
    ) -> CheckpointFixture {
        let wal_path = temporary_path("checkpoint-wal-source");
        let state_path = temporary_path("checkpoint-state-source");
        for path in [&wal_path, &state_path] {
            if path.exists() {
                std::fs::remove_dir_all(path).expect("clean fixture path");
            }
        }
        let mut wal_database = DB::open(
            &wal_path,
            Options {
                create_if_missing: true,
                ..Options::default()
            },
        )
        .expect("fixture WAL db");
        let mut state_database = DB::open(
            &state_path,
            Options {
                create_if_missing: true,
                ..Options::default()
            },
        )
        .expect("fixture state db");
        let mut radix = PersistentRadixMap::empty();
        for (leaf_key, leaf_value) in &machine_leaves {
            let decoded = decode_storage_payload(leaf_value).expect("machine decode");
            radix = radix
                .updated(leaf_key.clone(), decoded, Sha256::digest(leaf_value).into())
                .expect("machine radix");
        }
        let owner = [0x11; 32];
        let frame = crate::storage::native::build_runtime_frame_commit(
            crate::storage::native::CanonicalRuntimeFrameDraft {
                height: 100,
                timestamp: 1_000,
                prev_frame_hash: [0; 32],
                replica_meta_digest: [1; 32],
                runtime_component_digests: vec![],
                materialized_state: true,
                canonical_state: Some(crate::storage::native::CanonicalStateCommitment {
                    state_hash: [2; 32],
                    entity_hashes: vec![crate::storage::native::RuntimeFrameEntityHash {
                        entity_id: format!("0x{}", "11".repeat(32)),
                        hash: [3; 32],
                        cell_count: 1,
                    }],
                }),
                runtime_input: serde_json::json!({"runtimeTxs": [], "entityInputs": []}),
                runtime_machine_root: Some(crate::storage::native::RuntimeMachineGraphRoot {
                    root_hash: radix.root_hash(),
                    leaf_count: machine_leaves.len() as u64,
                }),
                account_authority_checkpoints: vec![],
                touched_entities: vec![],
                touched_accounts: vec![],
                touched_book_entities: vec![],
            },
            crate::storage::native::EntityContextPayloadRows::empty(),
            vec![],
            Some(crate::storage::native::CheckpointGraph {
                state_root: [2; 32],
                full: false,
                node_changes: Vec::new(),
                runtime_machine_leaves: machine_leaves
                    .iter()
                    .map(|(path_bytes, value_bytes)| {
                        crate::storage::native::RuntimeMachineLeafRow {
                            path_bytes: path_bytes.clone(),
                            value_bytes: value_bytes.clone(),
                        }
                    })
                    .collect(),
            }),
        )
        .expect("checkpoint frame")
        .commit
        .frame_bytes;
        wal_database
            .put(&frame_key(100), &frame)
            .expect("frame row");
        for (key, value) in crate::storage::outbox_index::first_frame_output_rows(100, &[]) {
            wal_database.put(&key, &value).expect("outbox index row");
        }
        wal_database
            .put(KEY_HEAD, &head_bytes(100, 100, 100))
            .expect("HEAD row");
        for (leaf_key, leaf_value) in &machine_leaves {
            let owner = [vec![0x16], leaf_key.clone()].concat();
            for (key, value) in crate::storage::native::physical_rows(&owner, leaf_value)
                .expect("TS physical machine rows")
            {
                wal_database.put(&key, &value).expect("machine leaf row");
            }
        }
        wal_database
            .put(
                &[vec![0x26], owner.to_vec(), vec![0; 12], vec![0x22; 20]].concat(),
                &crate::encode_storage_payload(&CanonicalValue::Object(Vec::new()))
                    .expect("replica meta value"),
            )
            .expect("WAL-owned replica meta row");
        state_database
            .put(
                &[vec![0x21], owner.to_vec()].concat(),
                &crate::encode_storage_payload(&CanonicalValue::Object(Vec::new()))
                    .expect("state value"),
            )
            .expect("state row");
        if let Some(key) = extra_state_key {
            state_database
                .put(
                    &key,
                    &crate::encode_storage_payload(&CanonicalValue::Object(Vec::new()))
                        .expect("extra state value"),
                )
                .expect("extra state row");
        }
        (
            RuntimeWalReader {
                database: wal_database,
                output_index: None,
            },
            RuntimeWalReader {
                database: state_database,
                output_index: None,
            },
            wal_path,
            state_path,
        )
    }

    fn head_bytes(latest: u64, materialized: u64, snapshot: u64) -> Vec<u8> {
        let value = serde_json::json!({
            "schemaVersion": crate::storage::STORAGE_SCHEMA_VERSION,
            "latestHeight": latest,
            "latestMaterializedHeight": materialized,
            "latestSnapshotHeight": snapshot,
            "snapshotPeriodFrames": 10_000,
            "retainSnapshots": 9_007_199_254_740_991_u64,
            "epochMaxBytes": 9_007_199_254_740_991_u64,
            "accountMerkleRadix": 16,
            "epochReplayBytes": 0,
            "retainedWalBytes": 0,
        });
        let canonical = crate::canonical_value_from_tagged_json(&value).expect("canonical HEAD");
        crate::encode_storage_payload(&canonical).expect("encoded HEAD")
    }

    fn replay_context_rows(entity: &str, signer: &str, profile: bool) -> EntityContextPayloadRows {
        replay_context_rows_with(entity, signer, profile, 0)
    }

    fn replay_context_rows_with(
        entity: &str,
        signer: &str,
        profile: bool,
        profile_pad: usize,
    ) -> EntityContextPayloadRows {
        let replica_id = format!("{entity}:{signer}");
        let peer = if profile_pad == 0 {
            serde_json::json!({"name":"peer"})
        } else {
            serde_json::json!({"name":"peer","pad":"p".repeat(profile_pad)})
        };
        let context = serde_json::json!({
            "version": 1,
            "proposerReplicaId": replica_id,
            "entityId": entity,
            "proposerSignerId": signer,
            "parentFrameHash": "genesis",
            "height": 1,
            "gossipProfiles": if profile { vec![peer] } else { vec![] },
            "peerAssertions": [],
            "htlc": {"version":1,"entries":[],"originated":[]},
        });
        let canonical = crate::canonical_value_from_tagged_json(&context).expect("context value");
        crate::processor::prepare_entity_context_rows(&replica_id, &canonical)
            .expect("context rows")
    }

    fn wal_reader(corruption: WalCorruption) -> (RuntimeWalReader, std::path::PathBuf) {
        let path = temporary_path("wal-source");
        if path.exists() {
            std::fs::remove_dir_all(&path).expect("clean fixture path");
        }
        let mut database = DB::open(
            &path,
            Options {
                create_if_missing: true,
                ..Options::default()
            },
        )
        .expect("fixture db");
        let profile_pad = if matches!(corruption, WalCorruption::ChunkedContextLeaf) {
            20_000
        } else {
            0
        };
        let contexts = replay_context_rows_with(ENTITY, SIGNER, true, profile_pad);
        let mut output_value = serde_json::json!({
            "entityId": format!("0x{}", "33".repeat(32)),
            "runtimeId": format!("0x{}", "44".repeat(20)),
            "signerId": "peer",
            "entityTxs": [],
            "sourceRuntimeFrame": {"height":7,"timestamp":70},
        });
        if matches!(corruption, WalCorruption::BoundedOutputRow) {
            output_value["pad"] =
                serde_json::Value::String("x".repeat(2 * CHUNK_PAYLOAD_BYTES + 123));
        }
        let output = crate::transport::msgpack::encode_framed(&output_value).expect("output");
        let encoded = crate::storage::native::build_runtime_frame_commit(
            crate::storage::native::CanonicalRuntimeFrameDraft {
                height: 7,
                timestamp: 70,
                prev_frame_hash: [0; 32],
                replica_meta_digest: [1; 32],
                runtime_component_digests: vec![],
                materialized_state: false,
                canonical_state: None,
                runtime_input: serde_json::json!({"runtimeTxs":[],"entityInputs":[]}),
                runtime_machine_root: None,
                account_authority_checkpoints: vec![],
                touched_entities: vec![],
                touched_accounts: vec![],
                touched_book_entities: vec![],
            },
            contexts.clone(),
            vec![output.clone()],
            None,
        )
        .expect("runtime frame");
        database
            .put(&frame_key(7), &encoded.commit.frame_bytes)
            .expect("frame row");
        for row in contexts.rows() {
            if matches!(corruption, WalCorruption::MissingContextPage)
                && row.kind()
                    == crate::storage::native::EntityContextPayloadKind::GossipProfileDigests
            {
                continue;
            }
            let owner = row.key(7).expect("context key");
            for (key, value) in crate::storage::native::physical_rows(&owner, row.value())
                .expect("TS physical context rows")
            {
                database.put(&key, &value).expect("context row");
            }
        }
        if matches!(corruption, WalCorruption::ForeignContext) {
            let foreign_entity = format!("0x{}", "55".repeat(32));
            let foreign_signer = format!("0x{}", "66".repeat(20));
            for row in replay_context_rows(&foreign_entity, &foreign_signer, false).rows() {
                database
                    .put(&row.key(7).expect("foreign key"), row.value())
                    .expect("foreign row");
            }
        }
        let output = if matches!(corruption, WalCorruption::WrongOutboxDigest) {
            crate::transport::msgpack::encode_framed(&serde_json::json!({"corrupt":true}))
                .expect("corrupt output")
        } else {
            output
        };
        let outbox_rows =
            crate::storage::outbox_index::first_frame_output_rows(7, std::slice::from_ref(&output));
        let [(index_key, index_row), (output_key, _)] = outbox_rows.as_slice() else {
            panic!("one index row and one body row");
        };
        database.put(index_key, index_row).expect("index row");
        if matches!(corruption, WalCorruption::BoundedOutputRow) {
            assert!(output.len() >= MAX_RUNTIME_OUTPUT_PAYLOAD_BYTES);
            let chunk_count = output.len().div_ceil(CHUNK_PAYLOAD_BYTES);
            let manifest = crate::transport::msgpack::encode_framed(&serde_json::json!({
                "kind": "boundedValue",
                "version": 1,
                "byteLength": output.len(),
                "chunkCount": chunk_count,
                "digest": format!("0x{}", hex(&Sha256::digest(&output))),
            }))
            .expect("manifest");
            database.put(output_key, &manifest).expect("manifest row");
            for (index, chunk) in output.chunks(CHUNK_PAYLOAD_BYTES).enumerate() {
                let key = chunk_key(output_key, index).expect("chunk key");
                database.put(&key, chunk).expect("chunk row");
            }
        } else {
            database.put(output_key, &output).expect("output row");
        }
        (
            RuntimeWalReader {
                database,
                output_index: None,
            },
            path,
        )
    }

    #[test]
    fn concrete_checkpoint_source_reads_exact_machine_and_path_rows() {
        let (mut reader, mut state_reader, wal_path, state_path) = checkpoint_reader(None);
        let source = reader
            .concrete_checkpoint_source(&mut state_reader, 100)
            .expect("exact checkpoint source");
        assert_eq!(source.height, 100);
        assert_eq!(source.runtime_machine_leaves.len(), 1);
        assert_eq!(source.state_rows.len(), 2);
        drop(reader);
        drop(state_reader);
        std::fs::remove_dir_all(wal_path).expect("clean WAL fixture");
        std::fs::remove_dir_all(state_path).expect("clean state fixture");
    }

    #[test]
    fn stable_runtime_machine_rows_are_visible_only_at_the_head_materialized_height() {
        let (mut reader, mut state_reader, wal_path, state_path) = checkpoint_reader(None);
        assert!(
            reader
                .runtime_machine_for_frame(100)
                .expect("current materialized machine")
                .is_some(),
        );

        reader
            .database
            .put(KEY_HEAD, &head_bytes(101, 101, 100))
            .expect("advance materialized pointer");
        assert!(
            reader
                .runtime_machine_for_frame(100)
                .expect("historical frame omits current-only graph")
                .is_none(),
        );
        let error = reader
            .concrete_checkpoint_source(&mut state_reader, 100)
            .expect_err("explicit historical checkpoint source must fail");
        assert_eq!(
            error.to_string(),
            "RUNTIME_LEVELDB_OUTPUT:CHECKPOINT_MACHINE_NOT_CURRENT:requested=100:current=101",
        );

        let no_materialized_pointer = crate::canonical_value_from_tagged_json(
            &serde_json::json!({"latestHeight": 101, "latestSnapshotHeight": 100}),
        )
        .expect("canonical HEAD without materialized pointer");
        let no_materialized_pointer = crate::encode_storage_payload(&no_materialized_pointer)
            .expect("encoded HEAD without materialized pointer");
        reader
            .database
            .put(KEY_HEAD, &no_materialized_pointer)
            .expect("replace HEAD without materialized pointer");
        assert_eq!(
            reader
                .runtime_machine_for_frame(100)
                .expect_err("snapshot pointer must not become a compatibility fallback")
                .to_string(),
            "RUNTIME_LEVELDB_OUTPUT:HEAD_LATEST_MATERIALIZED_HEIGHT",
        );

        drop(reader);
        drop(state_reader);
        std::fs::remove_dir_all(wal_path).expect("clean WAL fixture");
        std::fs::remove_dir_all(state_path).expect("clean state fixture");
    }

    #[test]
    fn canonical_checkpoint_source_imports_as_one_native_durable_head() {
        let (mut reader, mut state_reader, wal_path, state_path) = checkpoint_reader(None);
        let commit = reader
            .native_checkpoint_import_frame(&mut state_reader, 100)
            .expect("exact native import frame");
        let native_path = temporary_path("native-import");
        let mut store = crate::storage::native::NativeRuntimeStore::open(
            &native_path,
            crate::storage::native::NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..crate::storage::native::NativeStorageConfig::default()
            },
        )
        .expect("native store");
        store.import_checkpoint(commit).expect("synced import");
        assert_eq!(store.latest_height(), 100);
        let recovered = store.recover().expect("recover imported source");
        let checkpoint = recovered.checkpoint.expect("checkpoint");
        assert_eq!(checkpoint.height, 100);
        assert_eq!(checkpoint.state_root, [2; 32]);
        assert_eq!(checkpoint.runtime_machine_leaves.len(), 1);
        drop(store);
        drop(reader);
        drop(state_reader);
        std::fs::remove_dir_all(wal_path).expect("clean WAL fixture");
        std::fs::remove_dir_all(state_path).expect("clean state fixture");
        std::fs::remove_dir_all(native_path).expect("clean native fixture");
    }

    #[test]
    fn concrete_wal_source_preserves_exact_frame_context_and_outbox() {
        let (mut reader, path) = wal_reader(WalCorruption::None);
        let source = reader.concrete_wal_source(7).expect("exact WAL source");
        assert_eq!(source.height(), 7);
        assert_eq!(source.entity_contexts().len(), 1);
        assert_eq!(source.outputs().len(), 1);
        drop(reader);
        std::fs::remove_dir_all(path).expect("clean fixture");
    }

    #[test]
    fn concrete_wal_source_reassembles_bounded_outbox_rows() {
        let (mut reader, path) = wal_reader(WalCorruption::BoundedOutputRow);
        let source = reader
            .concrete_wal_source(7)
            .expect("bounded outbox row reassembled");
        assert_eq!(source.outputs().len(), 1);
        assert!(source.outputs()[0].len() >= MAX_RUNTIME_OUTPUT_PAYLOAD_BYTES);
        let raw = reader.raw_concrete_wal_rows(7).expect("raw rows");
        assert_eq!(raw.output_rows()[0], source.outputs()[0]);
        drop(reader);
        std::fs::remove_dir_all(path).expect("clean fixture");
    }

    #[test]
    fn concrete_wal_source_reassembles_a_chunked_context_leaf() {
        let (mut reader, path) = wal_reader(WalCorruption::ChunkedContextLeaf);
        let source = reader
            .concrete_wal_source(7)
            .expect("chunked context leaf reassembled");
        let replica_id = format!("{ENTITY}:{SIGNER}:1");
        let context = &source.entity_contexts()[&replica_id];
        assert_eq!(
            context.value["gossipProfiles"][0]["pad"]
                .as_str()
                .map(str::len),
            Some(20_000),
        );
        let raw = reader.raw_concrete_wal_rows(7).expect("raw rows");
        let profile_row = raw
            .context_rows
            .iter()
            .find(|(key, _)| key[key.len() - 5] == EntityContextPayloadKind::GossipProfile as u8)
            .expect("profile leaf");
        assert!(profile_row.1.len() >= MAX_RUNTIME_OUTPUT_PAYLOAD_BYTES);
        let stored = reader
            .database
            .get(&profile_row.0)
            .expect("owner row")
            .to_vec();
        assert!(stored.len() < MAX_RUNTIME_OUTPUT_PAYLOAD_BYTES);
        drop(reader);
        std::fs::remove_dir_all(path).expect("clean fixture");
    }

    #[test]
    fn concrete_checkpoint_source_reassembles_a_chunked_machine_leaf() {
        let pad = CanonicalValue::Array(vec![CanonicalValue::Object(vec![
            ("kind".into(), CanonicalValue::String("property".into())),
            ("name".into(), CanonicalValue::String("pad".into())),
        ])]);
        let large = machine_leaf(
            &pad,
            CanonicalValue::Object(vec![
                ("kind".into(), CanonicalValue::String("atom".into())),
                ("value".into(), CanonicalValue::String("b".repeat(30_000))),
            ]),
        );
        let (mut reader, mut state_reader, wal_path, state_path) =
            checkpoint_reader_with_machine(None, vec![root_machine_leaf(), large.clone()]);
        let owner = [vec![0x16], large.0.clone()].concat();
        let stored = reader.database.get(&owner).expect("owner row").to_vec();
        assert!(stored.len() < MAX_RUNTIME_OUTPUT_PAYLOAD_BYTES);
        let source = reader
            .concrete_checkpoint_source(&mut state_reader, 100)
            .expect("chunked machine leaf reassembled");
        assert!(source.runtime_machine_leaves.contains(&large));
        let machine = reader
            .runtime_machine_for_frame(100)
            .expect("machine graph")
            .expect("current machine");
        assert_eq!(machine["pad"].as_str().map(str::len), Some(30_000));
        drop(reader);
        drop(state_reader);
        std::fs::remove_dir_all(wal_path).expect("clean WAL fixture");
        std::fs::remove_dir_all(state_path).expect("clean state fixture");
    }

    #[test]
    fn concrete_wal_source_rejects_missing_page_wrong_outbox_and_foreign_context() {
        for (corruption, expected) in [
            (
                WalCorruption::MissingContextPage,
                "RRS_ENTITY_CONTEXT_MISSING",
            ),
            (
                WalCorruption::WrongOutboxDigest,
                "RUNTIME_LEVELDB_BOUNDED_DIGEST",
            ),
            (WalCorruption::ForeignContext, "WAL_CONTEXT_SET"),
        ] {
            let (mut reader, path) = wal_reader(corruption);
            let error = match reader.concrete_wal_source(7) {
                Ok(_) => panic!("corrupt WAL source accepted"),
                Err(error) => error,
            };
            assert!(
                error.to_string().contains(expected),
                "expected {expected}, got {error}"
            );
            drop(reader);
            std::fs::remove_dir_all(path).expect("clean fixture");
        }
    }

    #[test]
    fn concrete_checkpoint_source_rejects_foreign_and_retired_state_paths() {
        let foreign = [vec![0x21], vec![0x99; 32]].concat();
        let (mut reader, mut state_reader, wal_path, state_path) = checkpoint_reader(Some(foreign));
        assert!(
            reader
                .concrete_checkpoint_source(&mut state_reader, 100)
                .expect_err("foreign owner")
                .to_string()
                .contains("CHECKPOINT_STATE_OWNER_COUNT:2")
        );
        drop(reader);
        drop(state_reader);
        std::fs::remove_dir_all(wal_path).expect("clean foreign WAL fixture");
        std::fs::remove_dir_all(state_path).expect("clean foreign state fixture");

        let (mut reader, mut state_reader, wal_path, state_path) =
            checkpoint_reader(Some(vec![0x25, 1]));
        assert!(
            reader
                .concrete_checkpoint_source(&mut state_reader, 100)
                .expect_err("retired hash-addressed namespace")
                .to_string()
                .contains("CHECKPOINT_STATE_TAG_NONCANONICAL:0x25")
        );
        drop(reader);
        drop(state_reader);
        std::fs::remove_dir_all(wal_path).expect("clean retired WAL fixture");
        std::fs::remove_dir_all(state_path).expect("clean retired state fixture");
    }
}
