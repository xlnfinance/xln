//! Exact checkpoint-graph plus ordered Runtime-WAL recovery.

use std::collections::BTreeMap;

use rusty_leveldb::LdbIterator;

use super::NativeRuntimeStore;
use super::NativeStorageError;

type RawPathNodeRow = (Vec<u8>, Vec<u8>);
use super::codec::{decode_checkpoint, output_digest, validate_storage_row};
use super::entity_context::{
    EntityContextPayloadRow, EntityContextPayloadRows, entity_context_height_prefix,
    frame_entity_context_refs, parse_entity_context_payload_key,
};
use super::frame::validate_runtime_frame;
use super::keys::{
    KEY_NATIVE_CHECKPOINT, frame_key, is_path_node_key, runtime_machine_leaf_prefix,
};
use super::types::{
    DurableRuntimeFrame, NativeRuntimeRecovery, RecoveredCheckpoint, RecoveredOutboxFrame,
    RecoveredWalFrame, RuntimeMachineLeafRow,
};
use crate::storage::outbox_index::{OutputIndex, output_body_key, read_output_index};

impl NativeRuntimeStore {
    /// Read one already-durable frame for parity diagnostics.
    ///
    /// This is deliberately on-demand: successful production frames retain
    /// no second copy of their bytes, while a replay/shadow failure can still
    /// show the exact first field and outbox row that diverged.
    pub fn read_durable_frame(
        &mut self,
        height: u64,
    ) -> Result<RecoveredWalFrame, NativeStorageError> {
        self.ensure_healthy()?;
        if height == 0 || height > self.head.latest_height {
            return Err(NativeStorageError::NotDurable(height));
        }
        self.recover_frame(height)
    }

    /// An outbox is a snapshot, not a stream of deltas. Reissuing older
    /// snapshots would revive retired rows and duplicate retained ones.
    /// Checkpoint cadence governs reducer replay only.
    pub fn durable_outbox_for_resend(
        &mut self,
    ) -> Result<Option<DurableRuntimeFrame>, NativeStorageError> {
        self.ensure_healthy()?;
        let height = self.head.latest_height;
        if height == 0 {
            return Ok(None);
        }
        let bytes = self.required(&frame_key(height))?;
        let frame = validate_runtime_frame(&bytes)?;
        if frame.height != height {
            return Err(NativeStorageError::FrameHeight {
                key: height,
                frame: frame.height,
            });
        }
        let outputs = self.read_outputs(frame.output_count, &frame.output_digest, height)?;
        Ok(Some(DurableRuntimeFrame {
            timestamp: frame.timestamp,
            height,
            output_count: frame.output_count,
            output_digest: frame.output_digest,
            resident_outputs: Some(outputs),
            resident_output_values: std::cell::RefCell::new(None),
        }))
    }

    /// An imported checkpoint starts at its actual height. Restore route
    /// bindings from the available contiguous suffix without requiring a
    /// synthetic history before the import. The checkpoint and all following
    /// heights are mandatory even if a key is missing.
    pub(crate) fn first_route_height(&mut self) -> Result<u64, NativeStorageError> {
        self.ensure_healthy()?;
        let mut it = self
            .database
            .new_iter()
            .map_err(|error| NativeStorageError::Database(error.to_string()))?;
        it.seek(&frame_key(1));
        let Some((key, _)) = it.current() else {
            return Ok(1);
        };
        let Some(suffix) = key.strip_prefix(&[super::keys::KEY_FRAME]) else {
            return Ok(1);
        };
        let bytes: [u8; 8] = suffix
            .try_into()
            .map_err(|_| NativeStorageError::Checkpoint("frame-key"))?;
        let first = u64::from_be_bytes(bytes);
        Ok(first.min(self.head.latest_materialized_height.max(1)))
    }

    /// Rebuild the last materialized path graph, then return every exact WAL
    /// frame after it. The Runtime reducer replays this ordered tail before
    /// sockets or timers are enabled.
    pub fn recover(&mut self) -> Result<NativeRuntimeRecovery, NativeStorageError> {
        self.ensure_healthy()?;
        let checkpoint = self.recover_checkpoint()?;
        let start = checkpoint
            .as_ref()
            .map_or(1, |value| value.height.saturating_add(1));
        let mut wal_frames = Vec::new();
        for height in start..=self.head.latest_height {
            wal_frames.push(self.recover_frame(height)?);
        }
        let height = self.head.latest_height;
        let pending_outbox = if height == 0 {
            Vec::new()
        } else {
            let outputs = match wal_frames.last() {
                Some(frame) => frame.outputs.clone(),
                None => self.read_outputs_at(height)?,
            };
            vec![RecoveredOutboxFrame { height, outputs }]
        };
        Ok(NativeRuntimeRecovery {
            checkpoint,
            wal_frames,
            pending_outbox,
        })
    }

    pub(super) fn recover_checkpoint(
        &mut self,
    ) -> Result<Option<RecoveredCheckpoint>, NativeStorageError> {
        let Some(bytes) = self.database.get(KEY_NATIVE_CHECKPOINT) else {
            if self.head.latest_materialized_height != 0 {
                return Err(NativeStorageError::Checkpoint("missing"));
            }
            return Ok(None);
        };
        let (height, state_root) = decode_checkpoint(&bytes)?;
        if height != self.head.latest_materialized_height || height > self.head.latest_height {
            return Err(NativeStorageError::Checkpoint("height"));
        }
        Ok(Some(RecoveredCheckpoint {
            height,
            state_root,
            path_nodes: self.path_node_rows()?.into_iter().collect(),
            runtime_machine_leaves: self.runtime_machine_leaf_rows()?,
        }))
    }

    pub(super) fn recover_frame(
        &mut self,
        height: u64,
    ) -> Result<RecoveredWalFrame, NativeStorageError> {
        let frame_bytes = self.required(&frame_key(height))?;
        let validated = validate_runtime_frame(&frame_bytes)?;
        if validated.height != height {
            return Err(NativeStorageError::FrameHeight {
                key: height,
                frame: validated.height,
            });
        }
        let outputs =
            self.read_outputs(validated.output_count, &validated.output_digest, height)?;
        let entity_contexts = self.read_entity_contexts(height)?;
        if frame_entity_context_refs(&frame_bytes)? != entity_contexts.frame_refs() {
            return Err(NativeStorageError::EntityContext(
                super::EntityContextPayloadError::FrameRefs,
            ));
        }
        Ok(RecoveredWalFrame {
            height,
            frame_bytes,
            outputs,
            entity_contexts,
        })
    }

    pub(crate) fn read_outputs_at(
        &mut self,
        height: u64,
    ) -> Result<Vec<Vec<u8>>, NativeStorageError> {
        if height == 0 || height > self.head.latest_height {
            return Err(NativeStorageError::NotDurable(height));
        }
        let frame = self.required(&frame_key(height))?;
        let validated = validate_runtime_frame(&frame)?;
        if validated.height != height {
            return Err(NativeStorageError::FrameHeight {
                key: height,
                frame: validated.height,
            });
        }
        self.read_outputs(validated.output_count, &validated.output_digest, height)
    }

    pub(super) fn read_output_index(
        &mut self,
        height: u64,
    ) -> Result<Option<OutputIndex>, NativeStorageError> {
        let database = &mut self.database;
        read_output_index(
            &mut |key| Ok(database.get(key).map(|value| value.to_vec())),
            height,
            self.output_index.as_ref(),
        )
    }

    fn read_outputs(
        &mut self,
        output_count: usize,
        expected_digest: &[u8; 32],
        height: u64,
    ) -> Result<Vec<Vec<u8>>, NativeStorageError> {
        let index = self
            .read_output_index(height)?
            .ok_or_else(|| NativeStorageError::OutputIndex(format!("MISSING:{height}")))?;
        if index.refs.len() != output_count {
            return Err(NativeStorageError::FrameOutputCount {
                frame: output_count,
                rows: index.refs.len(),
            });
        }
        let mut rows = Vec::with_capacity(output_count);
        for reference in &index.refs {
            let bytes = self.required(&output_body_key(reference))?;
            validate_storage_row(&bytes)?;
            rows.push(bytes);
        }
        if output_digest(&rows)? != *expected_digest {
            return Err(NativeStorageError::OutputDigest(height));
        }
        Ok(rows)
    }

    fn read_entity_contexts(
        &mut self,
        height: u64,
    ) -> Result<EntityContextPayloadRows, NativeStorageError> {
        let prefix = entity_context_height_prefix(height)?;
        let mut iterator = self
            .database
            .new_iter()
            .map_err(|error| NativeStorageError::Database(error.to_string()))?;
        iterator.seek(&prefix);
        let mut rows = Vec::new();
        while let Some((key, value)) = iterator.current() {
            if !key.starts_with(&prefix) {
                break;
            }
            let (row_height, replica_id, kind, index) = parse_entity_context_payload_key(&key)?;
            if row_height != height {
                return Err(NativeStorageError::EntityContext(
                    super::EntityContextPayloadError::Key,
                ));
            }
            // Any row may be a bounded manifest; the 0x11 continuations sort
            // outside this height prefix and are read only through it.
            let value = super::bounded::collapse(&mut self.database, &key, &value)?;
            rows.push(EntityContextPayloadRow::new(
                replica_id, kind, index, value,
            )?);
            if !iterator.advance() {
                break;
            }
        }
        EntityContextPayloadRows::validate(rows).map_err(Into::into)
    }

    pub(super) fn required(&mut self, key: &[u8]) -> Result<Vec<u8>, NativeStorageError> {
        self.database
            .get(key)
            .map(|value| value.to_vec())
            .ok_or_else(|| NativeStorageError::Missing(key.to_vec()))
    }

    pub(super) fn path_node_keys(&mut self) -> Result<Vec<Vec<u8>>, NativeStorageError> {
        let logical = self
            .path_node_rows()?
            .into_iter()
            .map(|(key, _)| key)
            .collect::<Vec<_>>();
        let mut physical = Vec::new();
        for key in logical {
            physical.extend(super::bounded::previous_physical_keys(
                &mut self.database,
                &key,
            )?);
        }
        Ok(physical)
    }

    pub(crate) fn path_node_rows(&mut self) -> Result<Vec<RawPathNodeRow>, NativeStorageError> {
        let mut iterator = self
            .database
            .new_iter()
            .map_err(|error| NativeStorageError::Database(error.to_string()))?;
        iterator.seek(&[0]);
        let mut rows = BTreeMap::new();
        while let Some((key, value)) = iterator.current() {
            if is_path_node_key(&key) {
                rows.insert(key.to_vec(), value.to_vec());
            }
            if !iterator.advance() {
                break;
            }
        }
        rows.into_iter()
            .map(|(key, value)| {
                let value = super::bounded::collapse(&mut self.database, &key, &value)?;
                Ok((key, value))
            })
            .collect()
    }

    fn runtime_machine_leaf_rows(
        &mut self,
    ) -> Result<Vec<RuntimeMachineLeafRow>, NativeStorageError> {
        let prefix = runtime_machine_leaf_prefix();
        let mut iterator = self
            .database
            .new_iter()
            .map_err(|error| NativeStorageError::Database(error.to_string()))?;
        iterator.seek(&prefix);
        let mut rows = Vec::new();
        while let Some((key, value)) = iterator.current() {
            if !key.starts_with(&prefix) {
                break;
            }
            let path_bytes = key
                .get(prefix.len()..)
                .filter(|path| !path.is_empty())
                .ok_or(NativeStorageError::RuntimeMachinePath)?
                .to_vec();
            rows.push(RuntimeMachineLeafRow {
                path_bytes,
                value_bytes: super::bounded::collapse(&mut self.database, &key, &value)?,
            });
            if !iterator.advance() {
                break;
            }
        }
        Ok(rows)
    }
}
