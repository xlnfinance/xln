//! The durable outbox is a complete ordered snapshot. A socket completion
//! retires positions only in memory. The next fsync captures the survivors.
use super::*;
use serde_json::Value;

impl DirectOutboxPublisher {
    pub(super) fn target_count(&self) -> usize {
        self.pending.len()
            + self
                .deferred
                .targets
                .keys()
                .filter(|target| !self.pending.contains_key(*target))
                .count()
            + self
                .held
                .targets
                .iter()
                .filter(|id| {
                    !self.pending.contains_key(*id) && !self.deferred.targets.contains_key(*id)
                })
                .count()
    }

    /// Only the committer owns these positions. An envelope can cover several
    /// non-contiguous WAL rows, so neither socket order nor target order
    /// defines the order of the retained rows.
    pub(crate) fn prior_outputs(
        &mut self,
        store: &mut NativeRuntimeStore,
    ) -> Result<(Vec<Value>, PublicationReport), RuntimeTransportError> {
        let mut report = PublicationReport::default();
        self.collect_inbound_completions(&mut report)?;
        Ok((self.pending_rows_at_head(store)?, report))
    }

    /// Observe already collected completions only. A read must never consume
    /// a socket result or change which writes the processor reports.
    pub(crate) fn pending_rows_at_head(
        &self,
        store: &mut NativeRuntimeStore,
    ) -> Result<Vec<Value>, RuntimeTransportError> {
        if self.pending_rows == 0
            && self.deferred.positions.is_empty()
            && self.held.positions.is_empty()
        {
            return Ok(Vec::new());
        }
        let height = store.latest_height();
        if self.last_staged_height != Some(height) {
            return Err(RuntimeTransportError::Config("pending-outbox-height"));
        }
        let head = store
            .durable_outbox_for_resend()?
            .ok_or(RuntimeTransportError::Config("pending-outbox-absent"))?;
        if self.staged_digest != Some(head.output_digest()) {
            return Err(RuntimeTransportError::Config("pending-outbox-identity"));
        }
        let outputs = store.publication_outputs(&head)?;
        let mut keep = vec![false; outputs.len()];
        let pending = self
            .pending
            .values()
            .flatten()
            .flat_map(|e| e.row_positions.iter());
        let writing = self
            .in_flight
            .values()
            .filter_map(|e| e.positions.as_ref())
            .flatten();
        for &index in pending
            .chain(writing)
            .chain(self.deferred.positions.iter())
            .chain(&self.held.positions)
        {
            let flag = keep
                .get_mut(index)
                .ok_or(RuntimeTransportError::Config("pending-outbox-index"))?;
            if std::mem::replace(flag, true) {
                return Err(RuntimeTransportError::Config("pending-outbox-duplicate"));
            }
        }
        outputs
            .iter()
            .zip(keep)
            .filter(|(_, retain)| *retain)
            .map(|(row, _)| {
                crate::decode_storage_payload(row)
                    .map_err(|error| RuntimeTransportError::Outbox(error.to_string()))
            })
            .collect()
    }

    pub(crate) fn has_unstaged(&self) -> bool {
        !self.deferred.positions.is_empty()
    }

    pub(crate) fn prepare_snapshot(
        &self,
        frame: &mut crate::storage::native::EncodedRuntimeFrame,
    ) -> Result<PreparedSnapshot, RuntimeTransportError> {
        frame.validate_resident_values()?;
        Ok(PreparedSnapshot {
            height: frame.commit.height,
            digest: frame.output_digest,
            batch: self.prepare_rows(&frame.commit.outputs, frame.resident_output_values.take())?,
        })
    }

    pub(super) fn check_envelopes(
        &self,
        prepared: &PreparedEnvelopeBatch,
    ) -> Result<(), RuntimeTransportError> {
        for item in &prepared.envelopes {
            if item.row_count > self.config.max_queue_rows
                || item.durable_bytes > self.config.max_queue_bytes
            {
                return Err(RuntimeTransportError::Queue {
                    rows: item.row_count,
                    bytes: item.durable_bytes,
                });
            }
        }
        Ok(())
    }

    fn can_attempt(&self, target: &str) -> Result<bool, RuntimeTransportError> {
        Ok(!self.in_flight.contains_key(target)
            && self.retry_due(target)?
            && (self.inbound.can_deliver(target)?
                || (!self.inbound.has_open(target)? && self.config.routes.contains(target))))
    }

    fn free_after_writes(&self) -> (usize, usize) {
        self.in_flight.values().fold(
            (self.config.max_queue_rows, self.config.max_queue_bytes),
            |(rows, bytes), flight| {
                (
                    rows - flight.envelope.row_count,
                    bytes - flight.envelope.durable_bytes,
                )
            },
        )
    }

    /// Partition before changing any existing queues. On overflow offer one
    /// envelope per ready peer first. A parked prefix blocks its own tail only.
    fn stage_bounded(
        &mut self,
        mut prepared: PreparedEnvelopeBatch,
        replace: bool,
    ) -> Result<(), RuntimeTransportError> {
        let mut bindings = BTreeMap::new();
        if replace && !self.in_flight.is_empty() {
            let mut first = BTreeSet::new();
            prepared.envelopes.retain_mut(|new| {
                let Some(old) = self.in_flight.get(&new.target_runtime_id) else {
                    return true;
                };
                if first.insert(new.target_runtime_id.clone())
                    && old.positions.is_some()
                    && old.envelope.row_count == new.row_count
                    && old.envelope.durable_digest == new.durable_digest
                    && old.envelope.value == new.value
                {
                    bindings.insert(
                        new.target_runtime_id.clone(),
                        std::mem::take(&mut new.row_positions),
                    );
                    return false;
                }
                true
            });
        }
        let (mut rows, mut bytes) = self.free_after_writes();
        let mut deferred = DeferredOutbox::default();
        if prepared
            .envelopes
            .iter()
            .map(|e| e.row_count)
            .sum::<usize>()
            > rows
            || prepared
                .envelopes
                .iter()
                .map(|e| e.durable_bytes)
                .sum::<usize>()
                > bytes
        {
            let mut first = BTreeSet::new();
            let mut selected = Vec::new();
            let mut tails = Vec::new();
            for item in prepared.envelopes {
                let target = &item.target_runtime_id;
                if !first.insert(target.clone()) {
                    tails.push(item);
                } else if item.row_count <= rows
                    && item.durable_bytes <= bytes
                    && self.can_attempt(target)?
                {
                    rows -= item.row_count;
                    bytes -= item.durable_bytes;
                    selected.push(item);
                } else {
                    deferred.park(&item);
                }
            }
            for item in tails {
                if !deferred.targets.contains_key(&item.target_runtime_id)
                    && item.row_count <= rows
                    && item.durable_bytes <= bytes
                {
                    rows -= item.row_count;
                    bytes -= item.durable_bytes;
                    selected.push(item);
                } else {
                    deferred.park(&item);
                }
            }
            prepared.envelopes = selected;
        }
        // All decisions, identity checks and fallible session reads are complete.
        let (free_rows, free_bytes) = self.free_after_writes();
        self.pending_rows = self.config.max_queue_rows - free_rows;
        self.pending_bytes = self.config.max_queue_bytes - free_bytes;
        self.pending.clear();
        self.target_order.clear();
        for (id, flight) in &mut self.in_flight {
            self.pending.insert(id.clone(), VecDeque::new());
            if replace {
                flight.positions = bindings.remove(id);
            }
        }
        if replace {
            self.held = HeldRows {
                positions: std::mem::take(&mut prepared.held),
                targets: std::mem::take(&mut prepared.held_targets),
                bytes: prepared.held_bytes,
            };
        }
        self.deferred = deferred;
        self.stage(prepared)?;
        self.retry_after.retain(|target, _| {
            self.pending.contains_key(target) || self.deferred.targets.contains_key(target)
        });
        self.last_errors.retain(|target, _| {
            self.pending.contains_key(target) || self.deferred.targets.contains_key(target)
        });
        Ok(())
    }

    pub(crate) fn install_snapshot(
        &mut self,
        store: &mut NativeRuntimeStore,
        durable: &DurableRuntimeFrame,
        dispatch: bool,
    ) -> Result<PublicationReport, RuntimeTransportError> {
        let start = Instant::now();
        let batch = self.prepare_durable(store, durable)?;
        self.publish_snapshot(
            store,
            durable,
            PreparedSnapshot {
                height: durable.height(),
                digest: durable.output_digest(),
                batch,
            },
            start.elapsed(),
            dispatch,
        )
    }

    pub(crate) fn publish_snapshot(
        &mut self,
        store: &mut NativeRuntimeStore,
        durable: &DurableRuntimeFrame,
        prepared: PreparedSnapshot,
        prepare: Duration,
        dispatch: bool,
    ) -> Result<PublicationReport, RuntimeTransportError> {
        if prepared.height != durable.height() || prepared.digest != durable.output_digest() {
            return Err(RuntimeTransportError::Config("prepared-outbox-token"));
        }
        let started = Instant::now();
        let mut batch = prepared.batch;
        batch.bind_publication_frame(durable.height(), durable.timestamp());
        let (rows, envelopes, bytes) = (batch.row_count, batch.envelopes.len(), batch.bytes);
        self.stage_bounded(batch, true)?;
        self.last_staged_height = Some(durable.height());
        self.staged_digest = Some(durable.output_digest());
        let stage = started.elapsed();
        let mut report = PublicationReport {
            durable_height: durable.height(),
            durable_bytes: bytes,
            ..Default::default()
        };
        if dispatch {
            self.flush_pending(&mut report)?;
            self.promote_ready(store, &mut report)?;
        }
        if profile_publication() {
            let total = started.elapsed() + prepare;
            eprintln!(
                "RSCORE_PUBLICATION_PHASE h={} prepare={} stage={} flush={} total={} rows={} envelopes={} bytes={} inflight={} pendingTargets={} pendingRows={}",
                durable.height(),
                prepare.as_micros(),
                stage.as_micros(),
                (total - stage - prepare).as_micros(),
                total.as_micros(),
                rows,
                envelopes,
                bytes,
                self.in_flight.len(),
                report.targets_pending,
                report.rows_pending
            );
        }
        Ok(report)
    }

    pub(crate) fn retry_snapshot(
        &mut self,
        store: &mut NativeRuntimeStore,
    ) -> Result<PublicationReport, RuntimeTransportError> {
        let mut report = self.retry_pending()?;
        self.promote_ready(store, &mut report)?;
        Ok(report)
    }

    fn promote_ready(
        &mut self,
        store: &mut NativeRuntimeStore,
        report: &mut PublicationReport,
    ) -> Result<(), RuntimeTransportError> {
        if self.deferred.positions.is_empty() {
            return Ok(());
        }
        let (rows, bytes) = self.free_after_writes();
        let mut ready = false;
        for (target, &(needed, size)) in &self.deferred.targets {
            if rows >= needed
                && bytes >= size
                && !self.pending.contains_key(target)
                && self.can_attempt(target)?
            {
                ready = true;
                break;
            }
        }
        if !ready {
            return Ok(());
        }
        let head = store
            .durable_outbox_for_resend()?
            .ok_or(RuntimeTransportError::Config("deferred-outbox-absent"))?;
        if Some(head.height()) != self.last_staged_height {
            return Err(RuntimeTransportError::Config("deferred-outbox-height"));
        }
        if self.staged_digest != Some(head.output_digest()) {
            return Err(RuntimeTransportError::Config("deferred-outbox-identity"));
        }
        let mut prepared = self.prepare_durable(store, &head)?;
        let mut remaining = self.deferred.positions.clone();
        let mut expected_bytes = self.deferred.bytes;
        for item in self.pending.values().flatten() {
            remaining.extend(&item.row_positions);
            expected_bytes += item.durable_bytes;
        }
        prepared
            .envelopes
            .retain(|item| item.row_positions.iter().all(|i| remaining.contains(i)));
        prepared.row_count = prepared.envelopes.iter().map(|e| e.row_count).sum();
        prepared.bytes = prepared.envelopes.iter().map(|e| e.durable_bytes).sum();
        if prepared.row_count != remaining.len() || prepared.bytes != expected_bytes {
            return Err(RuntimeTransportError::Config("deferred-outbox-identity"));
        }
        self.stage_bounded(prepared, false)?;
        self.flush_pending(report)
    }
}

/// Only a matching fsynced token can release a prepared batch.
pub(crate) struct PreparedSnapshot {
    height: u64,
    digest: [u8; 32],
    batch: PreparedEnvelopeBatch,
}
