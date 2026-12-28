//! Single-writer native Runtime WAL and durable flat outbox.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rusty_leveldb::{
    CompressorId as _, DB, LdbIterator, Options, WriteBatch, compressor::SnappyCompressor,
};
use sha2::{Digest as _, Sha256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use super::bounded::{logical_length, physical_keys_for_length, physical_rows};
use super::codec::{
    decode_head, encode_checkpoint, encode_head, output_digest, validate_storage_row,
};
use super::frame::{
    CertifiedState, EncodedRuntimeFrame, ValidatedRuntimeFrame, validate_runtime_frame,
};
use super::fsync::{DurableEnv, sync_database_directory};
use super::keys::{KEY_HEAD, KEY_LIVE_ENTITY, KEY_NATIVE_CHECKPOINT, frame_key};
use super::keys::{KEY_RUNTIME_MACHINE_LEAF, runtime_machine_leaf_key};
use super::types::{
    DurableRuntimeFrame, NativeStorageConfig, NativeStorageTimings, PathNodeChange,
    RuntimeFrameCommit, StorageHead,
};
use super::{MAX_FRAME_BYTES, MAX_OUTPUT_BYTES, MAX_OUTPUT_ROWS, NativeStorageError};
use crate::storage::outbox_index::{
    OutputIndex, output_body_key, output_index_key, plan_output_rows,
};

/// Every stored machine key with the size of its row and, when known, the digest of the value.
type RuntimeMachineKeys = BTreeMap<Vec<u8>, (usize, Option<[u8; 32]>)>;

pub struct NativeRuntimeStore {
    pub(super) database: DB,
    path: PathBuf,
    config: NativeStorageConfig,
    pub(super) head: StorageHead,
    pub(super) poisoned: bool,
    dir_dirty: Arc<AtomicBool>,
    /// RAM mirror of the logical checkpoint path-node rows. Derived state:
    /// populated lazily from `path_node_rows` and advanced by exactly the
    /// `node_changes` that `persist_frame` makes durable, so cadence reads
    /// stop scanning the whole LevelDB graph. Dropped on a full checkpoint
    /// rewrite; a restart rebuilds it from disk.
    checkpoint_path_nodes: Option<BTreeMap<Vec<u8>, Vec<u8>>>,
    /// RAM mirror of the stable `0x16 || path` Runtime-machine keys, each
    /// row's logical byte length (which alone derives its 0x11 continuation
    /// keys), and the SHA-256 digest of its last written logical value. A
    /// restart performs one bounded scan without digests so the first
    /// checkpoint refreshes hashes; later checkpoints skip unchanged leaves.
    pub(super) runtime_machine_keys: Option<RuntimeMachineKeys>,
    /// Outbox index of the last frame this handle wrote. The next frame
    /// stores only what differs from it; a restart reads it from disk.
    pub(super) output_index: Option<OutputIndex>,
}

struct PreparedRuntimeFrame {
    frame: RuntimeFrameCommit,
    timestamp: u64,
    digest: [u8; 32],
    materialized_state: bool,
    certified: Option<CertifiedState>,
    next_head: StorageHead,
}

fn elapsed(started: Option<Instant>) -> Duration {
    started.map_or(Duration::ZERO, |started| started.elapsed())
}

impl NativeRuntimeStore {
    pub fn open(
        path: impl AsRef<Path>,
        config: NativeStorageConfig,
    ) -> Result<Self, NativeStorageError> {
        if config.checkpoint_period_frames == 0 {
            return Err(NativeStorageError::CheckpointPeriod);
        }
        let path = path.as_ref().to_path_buf();
        let dir_dirty = Arc::new(AtomicBool::new(true));
        let env: Box<dyn rusty_leveldb::env::Env> = if config.durable_fsync {
            Box::new(DurableEnv::new(Arc::clone(&dir_dirty)))
        } else {
            Box::new(rusty_leveldb::PosixDiskEnv::new())
        };
        let options = Options {
            env: Rc::new(env),
            // Compress SSTable blocks with Snappy and flush WAL buffers at
            // 32 MiB so durable WAL frames move into compressed SSTables
            // instead of sitting in a 256 MiB uncompressed .log file.
            write_buffer_size: 32 * 1024 * 1024,
            max_file_size: 64 * 1024 * 1024,
            compressor: SnappyCompressor::ID,
            create_if_missing: true,
            error_if_exists: false,
            paranoid_checks: true,
            ..Options::default()
        };
        let mut database = DB::open(&path, options)
            .map_err(|error| NativeStorageError::Database(error.to_string()))?;
        let head = read_head(&mut database)?;
        Ok(Self {
            database,
            path,
            config,
            head,
            poisoned: false,
            dir_dirty,
            checkpoint_path_nodes: None,
            runtime_machine_keys: None,
            output_index: None,
        })
    }

    /// Runtime-wide cadence from the committed HEAD, independent of which
    /// Entity happened to execute in the next frame.
    pub(crate) fn checkpoint_due(&self, height: u64) -> bool {
        crate::machine::materialization_due(
            height,
            self.head.latest_materialized_height,
            self.config.checkpoint_period_frames,
        )
    }

    pub(crate) fn adapter_storage_head(&self) -> serde_json::Value {
        serde_json::json!({"schemaVersion":self.head.schema_version,
            "latestHeight":self.head.latest_height,
            "latestMaterializedHeight":self.head.latest_materialized_height,
            // Native stores one rooted checkpoint graph, not TS archive snapshot copies.
            "latestSnapshotHeight":self.head.latest_materialized_height,
            "snapshotPeriodFrames":self.config.checkpoint_period_frames,
            "retainSnapshots":1,
            "epochMaxBytes":self.head.epoch_max_bytes,
            "accountMerkleRadix":self.head.account_merkle_radix,
            "epochReplayBytes":self.head.epoch_replay_bytes,
            "retainedWalBytes":self.head.retained_wal_bytes})
    }

    pub fn latest_height(&self) -> u64 {
        self.head.latest_height
    }

    /// Exact bytes retained by the canonical Runtime WAL head.
    ///
    /// This is a read-only projection of the same HEAD row advanced in the
    /// synced frame batch. Filesystem directory size is not equivalent: a
    /// LevelDB compaction may shrink it while the logical WAL grows.
    pub fn retained_wal_bytes(&self) -> u64 {
        self.head.retained_wal_bytes
    }

    /// Exact permanent checkpoint graph visible before the next cadence
    /// write. This is read only at cadence so carried Entity rows can remain
    /// untouched while native-owned rows are replaced in the same WAL batch.
    pub(crate) fn current_checkpoint_path_nodes(
        &mut self,
    ) -> Result<&BTreeMap<Vec<u8>, Vec<u8>>, NativeStorageError> {
        self.ensure_healthy()?;
        if self.checkpoint_path_nodes.is_none() {
            self.checkpoint_path_nodes = Some(self.path_node_rows()?.into_iter().collect());
        } else {
            #[cfg(debug_assertions)]
            {
                let fresh: BTreeMap<Vec<u8>, Vec<u8>> =
                    self.path_node_rows()?.into_iter().collect();
                assert!(
                    self.checkpoint_path_nodes.as_ref() == Some(&fresh),
                    "RSCORE_CHECKPOINT_PATH_NODE_CACHE_DIVERGED"
                );
            }
        }
        Ok(self
            .checkpoint_path_nodes
            .as_ref()
            .expect("populated above"))
    }

    pub fn append_frame(
        &mut self,
        frame: RuntimeFrameCommit,
    ) -> Result<DurableRuntimeFrame, NativeStorageError> {
        self.ensure_healthy()?;
        let prepared = self.prepare_frame(frame)?;
        self.persist_frame(prepared, false).map(|(frame, _)| frame)
    }

    /// Hot production seam for the sealed output of the canonical Runtime
    /// frame builder. It checks durable rows and checkpoint binding without
    /// decoding and re-encoding bytes that this process just constructed.
    pub(crate) fn append_encoded_frame(
        &mut self,
        mut encoded: EncodedRuntimeFrame,
        profile: bool,
    ) -> Result<(DurableRuntimeFrame, NativeStorageTimings), NativeStorageError> {
        self.ensure_healthy()?;
        let prepare_started = profile.then(Instant::now);
        validate_encoded_frame(&encoded)?;
        let resident_output_values = encoded.resident_output_values.take();
        let prepared = self.prepare_validated_frame(encoded.commit, encoded.validated)?;
        let prepare_validate = elapsed(prepare_started);
        let (mut durable, mut timings) = self.persist_frame(prepared, profile)?;
        timings.prepare_validate = prepare_validate;
        durable.resident_output_values = std::cell::RefCell::new(resident_output_values);
        Ok((durable, timings))
    }

    /// Atomically install one already-verified materialized Runtime checkpoint
    /// as the first native durable head. The import is a real WAL boundary:
    /// exact frame, outbox, Entity contexts, path-key state, Runtime-machine
    /// leaves and HEAD share one synced batch. Historical gaps are not filled
    /// with fake empty frames.
    pub fn import_checkpoint(
        &mut self,
        frame: RuntimeFrameCommit,
    ) -> Result<DurableRuntimeFrame, NativeStorageError> {
        self.ensure_healthy()?;
        if !self.is_pristine()? {
            return Err(NativeStorageError::CheckpointImportNotEmpty);
        }
        let checkpoint = frame
            .checkpoint
            .as_ref()
            .ok_or(NativeStorageError::CheckpointImportFullRequired)?;
        if !checkpoint.full {
            return Err(NativeStorageError::CheckpointImportFullRequired);
        }
        let envelope = validate_frame(&frame)?;
        self.validate_checkpoint(frame.height, &envelope, Some(checkpoint))?;
        let bytes = committed_bytes(&frame)?;
        let mut next_head = self.head.clone();
        next_head.latest_height = frame.height;
        next_head.latest_materialized_height = frame.height;
        next_head.epoch_replay_bytes = bytes;
        next_head.retained_wal_bytes = bytes;
        self.persist_frame(
            PreparedRuntimeFrame {
                timestamp: envelope.timestamp,
                frame,
                digest: envelope.output_digest,
                materialized_state: true,
                certified: envelope.certified,
                next_head,
            },
            false,
        )
        .map(|(frame, _)| frame)
    }

    pub fn read_durable_outputs(
        &mut self,
        durable: &DurableRuntimeFrame,
    ) -> Result<Vec<Vec<u8>>, NativeStorageError> {
        self.ensure_healthy()?;
        let outputs = self.read_outputs_at(durable.height)?;
        let actual = output_digest(&outputs)?;
        if outputs.len() != durable.output_count || actual != durable.output_digest {
            return Err(NativeStorageError::DurableToken(durable.height));
        }
        Ok(outputs)
    }

    /// Use the exact in-memory rows that have just crossed the synced batch.
    /// A restart has no resident copy and therefore falls back to the durable
    /// LevelDB rows. Either path is bound to the opaque count+digest token.
    pub(crate) fn publication_outputs<'a>(
        &mut self,
        durable: &'a DurableRuntimeFrame,
    ) -> Result<Cow<'a, [Vec<u8>]>, NativeStorageError> {
        if let Some(outputs) = durable.resident_outputs() {
            return Ok(Cow::Borrowed(outputs));
        }
        self.read_durable_outputs(durable).map(Cow::Owned)
    }

    fn prepare_frame(
        &self,
        frame: RuntimeFrameCommit,
    ) -> Result<PreparedRuntimeFrame, NativeStorageError> {
        let envelope = validate_frame(&frame)?;
        self.prepare_validated_frame(frame, envelope)
    }

    fn prepare_validated_frame(
        &self,
        frame: RuntimeFrameCommit,
        envelope: ValidatedRuntimeFrame,
    ) -> Result<PreparedRuntimeFrame, NativeStorageError> {
        let expected = self
            .head
            .latest_height
            .checked_add(1)
            .ok_or(NativeStorageError::HeightOverflow)?;
        if frame.height != expected {
            return Err(NativeStorageError::Height {
                expected,
                actual: frame.height,
            });
        }
        self.validate_checkpoint(frame.height, &envelope, frame.checkpoint.as_ref())?;
        let bytes = committed_bytes(&frame)?;
        let mut next_head = self.head.clone();
        next_head.latest_height = frame.height;
        if envelope.materialized_state {
            next_head.latest_materialized_height = frame.height;
        }
        next_head.epoch_replay_bytes = next_head
            .epoch_replay_bytes
            .checked_add(bytes)
            .ok_or(NativeStorageError::ByteCountOverflow)?;
        next_head.retained_wal_bytes = next_head
            .retained_wal_bytes
            .checked_add(bytes)
            .ok_or(NativeStorageError::ByteCountOverflow)?;
        Ok(PreparedRuntimeFrame {
            timestamp: envelope.timestamp,
            frame,
            digest: envelope.output_digest,
            materialized_state: envelope.materialized_state,
            certified: envelope.certified,
            next_head,
        })
    }

    fn validate_checkpoint(
        &self,
        height: u64,
        frame: &ValidatedRuntimeFrame,
        checkpoint: Option<&super::types::CheckpointGraph>,
    ) -> Result<(), NativeStorageError> {
        // Genesis-only WALs remain recoverable without a materialized graph;
        // the production machine requests one at height 1. Once a durable
        // head exists, enforce the same relative cadence as TypeScript.
        if self.head.latest_height > 0 && self.checkpoint_due(height) && checkpoint.is_none() {
            return Err(NativeStorageError::CheckpointRequired(height));
        }
        let Some(checkpoint) = checkpoint else {
            if frame.materialized_state || frame.runtime_machine_root.is_some() {
                return Err(NativeStorageError::Checkpoint("frame-without-graph"));
            }
            return Ok(());
        };
        if !frame.materialized_state {
            return Err(NativeStorageError::Checkpoint("non-materialized-graph"));
        }
        let machine_root = frame
            .runtime_machine_root
            .as_ref()
            .ok_or(NativeStorageError::RuntimeMachineRootMissing)?;
        super::codec::validate_checkpoint_rows(&checkpoint.node_changes)?;
        let mut machine_paths = BTreeSet::new();
        for leaf in &checkpoint.runtime_machine_leaves {
            if leaf.path_bytes.is_empty() || !machine_paths.insert(leaf.path_bytes.as_slice()) {
                return Err(NativeStorageError::RuntimeMachinePath);
            }
        }
        let expected_leaf_count = usize::try_from(machine_root.leaf_count)
            .map_err(|_| NativeStorageError::RuntimeMachinePath)?;
        crate::rebuild_runtime_machine_graph(
            checkpoint
                .runtime_machine_leaves
                .iter()
                .map(|leaf| (leaf.path_bytes.clone(), leaf.value_bytes.clone()))
                .collect(),
            &encode_hex_prefixed(&machine_root.root_hash),
            expected_leaf_count,
        )?;
        Ok(())
    }

    /// Restore needs the manifest of every certified Entity and refuses the
    /// rows of any other one. Carried rows passed this check when written.
    fn validate_state_owners(
        &self,
        checkpoint: &super::types::CheckpointGraph,
        certified: &CertifiedState,
    ) -> Result<(), NativeStorageError> {
        let written: BTreeMap<_, _> = (checkpoint.node_changes.iter())
            .map(|change| (change.key.as_bytes(), change.value.is_some()))
            .collect();
        let foreign = |key: &[u8]| {
            let owner = <[u8; 32]>::try_from(&key[1..33]).expect("path key names its owner");
            !certified.entities.contains_key(&owner)
        };
        if written
            .iter()
            .any(|(key, present)| *present && foreign(key))
        {
            return Err(NativeStorageError::Checkpoint(
                "state-row-of-uncertified-entity",
            ));
        }
        let carried = self
            .checkpoint_path_nodes
            .as_ref()
            .filter(|_| !checkpoint.full);
        for owner in certified.entities.keys() {
            let manifest = [&[KEY_LIVE_ENTITY][..], owner].concat();
            let present = written.get(manifest.as_slice()).copied();
            if !present.unwrap_or_else(|| carried.is_some_and(|rows| rows.contains_key(&manifest)))
            {
                return Err(NativeStorageError::Checkpoint(
                    "certified-entity-without-manifest",
                ));
            }
        }
        Ok(())
    }

    fn persist_frame(
        &mut self,
        mut prepared: PreparedRuntimeFrame,
        profile: bool,
    ) -> Result<(DurableRuntimeFrame, NativeStorageTimings), NativeStorageError> {
        if prepared.materialized_state && self.runtime_machine_keys.is_none() {
            self.runtime_machine_keys = Some(runtime_machine_keys(&mut self.database)?);
        }
        let full = (prepared.frame.checkpoint.as_ref()).map(|checkpoint| checkpoint.full);
        if prepared.materialized_state
            && full == Some(false)
            && self.checkpoint_path_nodes.is_none()
        {
            self.checkpoint_path_nodes = Some(self.path_node_rows()?.into_iter().collect());
        }
        let checkpoint = (prepared.frame.checkpoint.as_ref()).zip(prepared.certified.as_ref());
        if let Some((checkpoint, certified)) = checkpoint {
            self.validate_state_owners(checkpoint, certified)?;
        }
        let batch_started = profile.then(Instant::now);
        let mut batch = WriteBatch::default();
        if full == Some(true) {
            for key in self.path_node_keys()? {
                batch.delete(&key);
            }
        }
        let parent_height = prepared.frame.height.saturating_sub(1);
        let parent_index = match self.output_index.take() {
            Some(index) if index.height == parent_height => Some(index),
            _ => self.read_output_index(parent_height)?,
        };
        let (output_index, output_bytes) =
            put_frame_rows(&mut batch, &prepared.frame, parent_index.as_ref())?;
        let head = &mut prepared.next_head;
        for total in [&mut head.epoch_replay_bytes, &mut head.retained_wal_bytes] {
            *total = total
                .checked_add(output_bytes)
                .ok_or(NativeStorageError::ByteCountOverflow)?;
        }
        let next_runtime_machine_keys = if let Some(checkpoint) = &prepared.frame.checkpoint
            && let Some(certified) = &prepared.certified
        {
            // Stable Runtime-machine keys carry only the latest materialized
            // checkpoint. Remove exactly paths absent from the new graph and
            // overwrite retained paths in the same batch as frame, checkpoint
            // pointer and HEAD.
            let next = put_runtime_machine_rows(
                &mut batch,
                checkpoint,
                self.runtime_machine_keys
                    .as_ref()
                    .expect("loaded for a materialized checkpoint"),
            )?;
            let prior = self.checkpoint_path_nodes.as_ref();
            put_checkpoint_rows(
                &mut batch,
                prepared.frame.height,
                &certified.root,
                checkpoint,
                prior.filter(|_| !checkpoint.full),
            )?;
            Some(next)
        } else {
            None
        };
        batch.put(KEY_HEAD, &encode_head(&prepared.next_head)?);
        let batch_build = elapsed(batch_started);
        let write_started = profile.then(Instant::now);
        if let Err(error) = self.database.write(batch, self.config.durable_fsync) {
            self.poisoned = true;
            return Err(NativeStorageError::Database(error.to_string()));
        }
        let db_write_sync = elapsed(write_started);
        let directory_sync =
            if self.config.durable_fsync && self.dir_dirty.swap(false, Ordering::AcqRel) {
                let directory_started = profile.then(Instant::now);
                if let Err(error) = sync_database_directory(&self.path) {
                    self.dir_dirty.store(true, Ordering::Release);
                    self.poisoned = true;
                    return Err(error);
                }
                elapsed(directory_started)
            } else {
                Duration::ZERO
            };
        let post_commit_started = profile.then(Instant::now);
        match prepared.frame.checkpoint.as_mut() {
            Some(checkpoint) if checkpoint.full => {
                self.checkpoint_path_nodes = Some(
                    std::mem::take(&mut checkpoint.node_changes)
                        .into_iter()
                        .filter_map(|change| {
                            change
                                .value
                                .map(|value| (change.key.as_bytes().to_vec(), value))
                        })
                        .collect(),
                );
            }
            Some(checkpoint) if prepared.materialized_state => {
                if let Some(cache) = self.checkpoint_path_nodes.as_mut() {
                    for change in std::mem::take(&mut checkpoint.node_changes) {
                        match change.value {
                            Some(value) => {
                                cache.insert(change.key.as_bytes().to_vec(), value);
                            }
                            None => {
                                cache.remove(change.key.as_bytes());
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        if let Some(keys) = next_runtime_machine_keys {
            self.runtime_machine_keys = Some(keys);
        }
        self.head = prepared.next_head;
        self.output_index = Some(output_index);
        let height = prepared.frame.height;
        let output_count = prepared.frame.outputs.len();
        let durable = DurableRuntimeFrame {
            height,
            timestamp: prepared.timestamp,
            output_count,
            output_digest: prepared.digest,
            resident_outputs: Some(prepared.frame.outputs),
            resident_output_values: std::cell::RefCell::new(None),
        };
        let post_commit = elapsed(post_commit_started);
        Ok((
            durable,
            NativeStorageTimings {
                prepare_validate: Duration::ZERO,
                batch_build,
                db_write_sync,
                directory_sync,
                post_commit,
            },
        ))
    }

    pub(super) fn ensure_healthy(&self) -> Result<(), NativeStorageError> {
        if self.poisoned {
            Err(NativeStorageError::Poisoned)
        } else {
            Ok(())
        }
    }

    /// True only before this store owns any checkpoint, Runtime WAL row, or
    /// auxiliary durable state. Fresh-genesis admission uses this exact
    /// physical check; a non-pristine store with a missing checkpoint is
    /// corruption and must go through restore's loud failure path.
    pub fn is_pristine(&mut self) -> Result<bool, NativeStorageError> {
        if self.head != super::types::StorageHead::default() {
            return Ok(false);
        }
        let mut iterator = self
            .database
            .new_iter()
            .map_err(|error| NativeStorageError::Database(error.to_string()))?;
        iterator.seek(&[0]);
        while let Some((key, _)) = iterator.current() {
            if key != KEY_HEAD {
                return Ok(false);
            }
            if !iterator.advance() {
                break;
            }
        }
        Ok(true)
    }
}

fn check_frame_sizes(frame: &RuntimeFrameCommit) -> Result<(), NativeStorageError> {
    if frame.frame_bytes.len() > MAX_FRAME_BYTES {
        return Err(NativeStorageError::FrameBytes(frame.frame_bytes.len()));
    }
    if frame.outputs.len() > MAX_OUTPUT_ROWS {
        return Err(NativeStorageError::OutputCount(frame.outputs.len()));
    }
    match frame
        .outputs
        .iter()
        .find(|row| row.len() > MAX_OUTPUT_BYTES)
    {
        Some(row) => Err(NativeStorageError::OutputBytes(row.len())),
        None => Ok(()),
    }
}

fn validate_frame(frame: &RuntimeFrameCommit) -> Result<ValidatedRuntimeFrame, NativeStorageError> {
    check_frame_sizes(frame)?;
    let validated = validate_runtime_frame(&frame.frame_bytes)?;
    if validated.entity_context_refs != frame.entity_contexts.frame_refs() {
        return Err(NativeStorageError::EntityContext(
            super::EntityContextPayloadError::FrameRefs,
        ));
    }
    if validated.height != frame.height {
        return Err(NativeStorageError::FrameHeight {
            key: frame.height,
            frame: validated.height,
        });
    }
    if validated.output_count != frame.outputs.len() {
        return Err(NativeStorageError::FrameOutputCount {
            frame: validated.output_count,
            rows: frame.outputs.len(),
        });
    }
    for output in &frame.outputs {
        validate_storage_row(output)?;
    }
    let digest = output_digest(&frame.outputs)?;
    if digest != validated.output_digest {
        return Err(NativeStorageError::OutputDigest(frame.height));
    }
    Ok(validated)
}

impl EncodedRuntimeFrame {
    pub(crate) fn validate_resident_values(&self) -> Result<(), NativeStorageError> {
        let frame = &self.commit;
        if self
            .resident_output_values
            .as_ref()
            .is_some_and(|values| values.len() != frame.outputs.len())
        {
            return Err(NativeStorageError::DurableToken(frame.height));
        }
        #[cfg(debug_assertions)]
        if let Some(values) = &self.resident_output_values {
            for (value, bytes) in values.iter().zip(&frame.outputs) {
                let rebuilt = crate::transport::msgpack::encode_framed(value)
                    .map_err(|_| NativeStorageError::DurableToken(frame.height))?;
                if &rebuilt != bytes {
                    return Err(NativeStorageError::DurableToken(frame.height));
                }
            }
        }
        Ok(())
    }
}

fn validate_encoded_frame(encoded: &EncodedRuntimeFrame) -> Result<(), NativeStorageError> {
    let frame = &encoded.commit;
    let validated = &encoded.validated;
    // Rows were built by this process's own frame builder and are bound by the
    // validated output digest checked below; size is the only durable-side
    // constraint left. Decoding each row again re-parsed bytes this process
    // just constructed (the import path keeps full validation).
    check_frame_sizes(frame)?;
    if frame.height != validated.height {
        return Err(NativeStorageError::FrameHeight {
            key: frame.height,
            frame: validated.height,
        });
    }
    if encoded.frame_hash != validated.frame_hash
        || encoded.output_digest != validated.output_digest
        || frame.outputs.len() != validated.output_count
    {
        return Err(NativeStorageError::DurableToken(frame.height));
    }
    encoded.validate_resident_values()
}

/// Frame and Entity-context bytes. `put_frame_rows` reports the outbox rows,
/// which depend on what the parent frame already stores.
fn committed_bytes(frame: &RuntimeFrameCommit) -> Result<u64, NativeStorageError> {
    let context_bytes = frame.entity_contexts.rows().iter().try_fold(
        frame.frame_bytes.len() as u64,
        |total, row| {
            let row_bytes = u64::try_from(row.value().len())
                .map_err(|_| NativeStorageError::ByteCountOverflow)?;
            let key_bytes = u64::try_from(row.key(frame.height)?.len())
                .map_err(|_| NativeStorageError::ByteCountOverflow)?;
            total
                .checked_add(row_bytes)
                .and_then(|value| value.checked_add(key_bytes))
                .ok_or(NativeStorageError::ByteCountOverflow)
        },
    )?;
    Ok(context_bytes)
}

fn put_frame_rows(
    batch: &mut WriteBatch,
    frame: &RuntimeFrameCommit,
    parent_index: Option<&OutputIndex>,
) -> Result<(OutputIndex, u64), NativeStorageError> {
    batch.put(&frame_key(frame.height), &frame.frame_bytes);
    let planned = plan_output_rows(frame.height, &frame.outputs, parent_index)?;
    let index_key = output_index_key(frame.height);
    batch.put(&index_key, &planned.index_row);
    let mut output_bytes = index_key.len() + planned.index_row.len();
    for position in planned.stored {
        let key = output_body_key(&planned.index.refs[position]);
        batch.put(&key, &frame.outputs[position]);
        output_bytes += key.len() + frame.outputs[position].len();
    }
    for row in frame.entity_contexts.rows() {
        for (physical_key, physical_value) in physical_rows(&row.key(frame.height)?, row.value())? {
            batch.put(&physical_key, &physical_value);
        }
    }
    Ok((planned.index, output_bytes as u64))
}

/// `prior` is the checkpoint that an incremental one changes. A full one has already deleted it.
fn put_checkpoint_rows(
    batch: &mut WriteBatch,
    height: u64,
    state_root: &[u8; 32],
    checkpoint: &super::types::CheckpointGraph,
    prior: Option<&BTreeMap<Vec<u8>, Vec<u8>>>,
) -> Result<(), NativeStorageError> {
    for PathNodeChange { key, value } in &checkpoint.node_changes {
        if let Some(previous) = prior.and_then(|prior| prior.get(key.as_bytes())) {
            for physical_key in physical_keys_for_length(key.as_bytes(), previous.len())? {
                batch.delete(&physical_key);
            }
        }
        if let Some(value) = value {
            for (physical_key, physical_value) in physical_rows(key.as_bytes(), value)? {
                batch.put(&physical_key, &physical_value);
            }
        }
    }
    batch.put(
        KEY_NATIVE_CHECKPOINT,
        &encode_checkpoint(height, state_root)?,
    );
    Ok(())
}

pub(super) fn put_runtime_machine_rows(
    batch: &mut WriteBatch,
    graph: &super::types::CheckpointGraph,
    prior: &RuntimeMachineKeys,
) -> Result<RuntimeMachineKeys, NativeStorageError> {
    let mut next = BTreeMap::new();
    let mut next_physical = BTreeSet::new();
    for leaf in &graph.runtime_machine_leaves {
        let key = runtime_machine_leaf_key(&leaf.path_bytes)?;
        let digest: [u8; 32] = Sha256::digest(&leaf.value_bytes).into();
        let unchanged = prior.get(&key) == Some(&(leaf.value_bytes.len(), Some(digest)));
        if unchanged {
            for physical_key in physical_keys_for_length(&key, leaf.value_bytes.len())? {
                next_physical.insert(physical_key);
            }
        } else {
            for (physical_key, physical_value) in physical_rows(&key, &leaf.value_bytes)? {
                batch.put(&physical_key, &physical_value);
                next_physical.insert(physical_key);
            }
        }
        next.insert(key, (leaf.value_bytes.len(), Some(digest)));
    }
    // A removed path, or a retained path whose value shrank below or across
    // a chunk boundary, leaves exactly these physical rows behind.
    for (key, (length, _)) in prior {
        for physical_key in physical_keys_for_length(key, *length)? {
            if !next_physical.contains(&physical_key) {
                batch.delete(&physical_key);
            }
        }
    }
    Ok(next)
}

fn runtime_machine_keys(
    database: &mut DB,
) -> Result<RuntimeMachineKeys, NativeStorageError> {
    let mut iterator = database
        .new_iter()
        .map_err(|error| NativeStorageError::Database(error.to_string()))?;
    iterator.seek(&[KEY_RUNTIME_MACHINE_LEAF]);
    let mut keys = BTreeMap::new();
    while let Some((key, value)) = iterator.current() {
        if key.first() != Some(&KEY_RUNTIME_MACHINE_LEAF) {
            break;
        }
        if key.len() == 1 {
            return Err(NativeStorageError::RuntimeMachinePath);
        }
        keys.insert(key.to_vec(), (logical_length(&value)?, None));
        if !iterator.advance() {
            break;
        }
    }
    Ok(keys)
}

fn read_head(database: &mut DB) -> Result<StorageHead, NativeStorageError> {
    database
        .get(KEY_HEAD)
        .map(|bytes| decode_head(&bytes))
        .transpose()
        .map(|head| head.unwrap_or_default())
}
