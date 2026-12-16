use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use crate::storage::native::{DurableRuntimeFrame, NativeRuntimeStore};

use super::RuntimeTransportError;
use super::crypto::{EncryptionIdentity, derive_local_runtime_id, encryption_identity};
use super::inbound::{InboundSessionTable, OutboundCompletion, QueueOwnedResult};
use super::routing::{
    DirectRouteTable, OutboundEnvelope, PreparedEnvelopeBatch, normalize_entity_id,
    prepare_envelopes, prepare_envelopes_from_values,
};
use super::session::{DirectSession, SessionConfig};

const DEFAULT_MAX_QUEUE_ROWS: usize = 10_000;
const DEFAULT_MAX_QUEUE_BYTES: usize = 512 * 1024 * 1024;
const DEFAULT_MAX_ENVELOPE_ROWS: usize = 10_000;
const DEFAULT_MAX_PLAINTEXT_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_MESSAGE_BYTES: usize = 256 * 1024 * 1024;
const TARGET_RETRY_BACKOFF: Duration = Duration::from_millis(100);

fn profile_publication() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("XLN_RSCORE_PROFILE_PUBLICATION").as_deref() == Ok("1"))
}

#[derive(Clone, Debug)]
pub struct DirectOutboxPublisherConfig {
    pub source_seed: String,
    pub source_signer_id: String,
    pub routes: DirectRouteTable,
    pub local_entity_signers: BTreeMap<String, String>,
    pub max_queue_rows: usize,
    pub max_queue_bytes: usize,
    pub max_envelope_rows: usize,
    pub max_plaintext_bytes: usize,
    pub max_message_bytes: usize,
    pub reconnect_attempts: usize,
    pub io_timeout: Duration,
}

impl DirectOutboxPublisherConfig {
    pub fn production(
        source_seed: impl Into<String>,
        source_signer_id: impl Into<String>,
        routes: DirectRouteTable,
    ) -> Self {
        Self {
            source_seed: source_seed.into(),
            source_signer_id: source_signer_id.into(),
            routes,
            local_entity_signers: BTreeMap::new(),
            max_queue_rows: DEFAULT_MAX_QUEUE_ROWS,
            max_queue_bytes: DEFAULT_MAX_QUEUE_BYTES,
            max_envelope_rows: DEFAULT_MAX_ENVELOPE_ROWS,
            max_plaintext_bytes: DEFAULT_MAX_PLAINTEXT_BYTES,
            max_message_bytes: DEFAULT_MAX_MESSAGE_BYTES,
            reconnect_attempts: 2,
            io_timeout: Duration::from_secs(10),
        }
    }

    pub fn with_local_entity(
        mut self,
        entity_id: &str,
        signer_id: &str,
    ) -> Result<Self, RuntimeTransportError> {
        let entity_id = normalize_entity_id(entity_id)?;
        let signer_id = signer_id.trim().to_ascii_lowercase();
        if signer_id.is_empty() {
            return Err(RuntimeTransportError::Config("local-signer-id"));
        }
        if self
            .local_entity_signers
            .insert(entity_id.clone(), signer_id)
            .is_some()
        {
            return Err(RuntimeTransportError::Route(format!(
                "duplicate-local:{entity_id}"
            )));
        }
        Ok(self)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PublicationReport {
    pub durable_height: u64,
    pub rows_published: usize,
    pub envelopes_published: usize,
    pub durable_bytes: usize,
    pub reconnects: usize,
    pub targets_pending: usize,
    pub rows_pending: usize,
    pub bytes_pending: usize,
    pub failed_targets: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PublicationBacklog {
    pub targets: usize,
    pub rows: usize,
    pub bytes: usize,
    pub failures: BTreeMap<String, String>,
    /// Actual completed writes, including those between two Runtime frames.
    pub total_rows_published: usize,
    pub total_envelopes_published: usize,
}

/// Positions, not a second unbounded copy of encoded or decoded outputs.
/// The only body for a deferred envelope lives in the verified WAL at HEAD.
#[derive(Default)]
struct DeferredOutbox {
    positions: BTreeSet<usize>,
    // Only the first parked envelope of a target may go next.
    targets: BTreeMap<String, (usize, usize)>,
    bytes: usize,
}

impl DeferredOutbox {
    fn park(&mut self, envelope: &OutboundEnvelope) {
        self.targets
            .entry(envelope.target_runtime_id.clone())
            .or_insert((envelope.row_count, envelope.durable_bytes));
        self.positions.extend(&envelope.row_positions);
        self.bytes += envelope.durable_bytes;
    }
}

#[derive(Default)]
struct HeldRows {
    positions: Vec<usize>,
    targets: BTreeSet<String>,
    bytes: usize,
}

/// A new inbound session can bypass a failed dial. Retrying a failed
/// write on the same open session still waits for the backoff.
enum RetryAfter {
    Dial(Instant),
    Write(Instant),
}

pub struct DirectOutboxPublisher {
    config: DirectOutboxPublisherConfig,
    source_runtime_id: String,
    identity: EncryptionIdentity,
    inbound: InboundSessionTable,
    pending: BTreeMap<String, VecDeque<OutboundEnvelope>>,
    /// At most one socket write per target is in flight. This preserves each
    /// target's canonical FIFO while allowing the single Runtime writer to
    /// start the next independent frame instead of waiting for every socket.
    /// Completion is transient transport state and is never persisted.
    in_flight: BTreeMap<String, InFlightEnvelope>,
    inbound_completion_tx: SyncSender<OutboundCompletion>,
    inbound_completion_rx: Receiver<OutboundCompletion>,
    target_order: VecDeque<String>,
    retry_after: BTreeMap<String, RetryAfter>,
    last_errors: BTreeMap<String, String>,
    pending_rows: usize,
    pending_bytes: usize,
    last_staged_height: Option<u64>,
    staged_digest: Option<[u8; 32]>,
    deferred: DeferredOutbox,
    held: HeldRows,
    total_rows_published: usize,
    total_envelopes_published: usize,
}

struct InFlightEnvelope {
    envelope: Arc<OutboundEnvelope>,
    reconnects: usize,
    /// None means a later snapshot superseded this write. A late failure
    /// cannot put that obsolete payload back into the new queue.
    positions: Option<Vec<usize>>,
}

impl DirectOutboxPublisher {
    pub fn new(config: DirectOutboxPublisherConfig) -> Result<Self, RuntimeTransportError> {
        validate_config(&config)?;
        let (inbound_completion_tx, inbound_completion_rx) =
            sync_channel(config.max_queue_rows.max(1));
        let source_runtime_id =
            derive_local_runtime_id(&config.source_seed, &config.source_signer_id)?;
        let identity = encryption_identity(&config.source_seed);
        Ok(Self {
            config,
            source_runtime_id,
            identity,
            inbound: InboundSessionTable::default(),
            pending: BTreeMap::new(),
            in_flight: BTreeMap::new(),
            inbound_completion_tx,
            inbound_completion_rx,
            target_order: VecDeque::new(),
            retry_after: BTreeMap::new(),
            last_errors: BTreeMap::new(),
            pending_rows: 0,
            pending_bytes: 0,
            last_staged_height: None,
            staged_digest: None,
            deferred: DeferredOutbox::default(),
            held: HeldRows::default(),
            total_rows_published: 0,
            total_envelopes_published: 0,
        })
    }

    /// Bind the Hub's authenticated inbound sessions. Route selection then
    /// prefers an open inbound session and only dials hub-to-hub peers that
    /// never connected to us.
    pub fn attach_inbound_sessions(&mut self, inbound: InboundSessionTable) {
        self.inbound = inbound;
    }

    /// Publish only rows proven durable by the exact token returned after
    /// LevelDB sync and directory fsync. A successful WebSocket write retires
    /// the envelope in memory; the transport has deliberately no positive ACK.
    pub fn publish_durable(
        &mut self,
        store: &mut NativeRuntimeStore,
        durable: &DurableRuntimeFrame,
    ) -> Result<PublicationReport, RuntimeTransportError> {
        if self
            .last_staged_height
            .is_some_and(|h| durable.height() <= h)
        {
            let mut report = PublicationReport {
                durable_height: durable.height(),
                ..PublicationReport::default()
            };
            self.flush_pending(&mut report)?;
            return Ok(report);
        }
        let prepared = self.prepare_durable(store, durable)?;
        // This standalone API has no next-frame reducer to carry a lone half.
        if let Some(index) = prepared.held.first() {
            return Err(RuntimeTransportError::Outbox(format!(
                "cross-j-held-without-carry:{index}"
            )));
        }
        self.ensure_queue_capacity(&prepared)?;
        let mut report = PublicationReport {
            durable_height: durable.height(),
            durable_bytes: prepared.bytes,
            ..PublicationReport::default()
        };
        self.stage(prepared)?;
        self.last_staged_height = Some(durable.height());
        self.flush_pending(&mut report)?;
        Ok(report)
    }

    /// Replay-only terminal for the production durable path. It re-reads the
    /// fsynced rows and performs the identical decode, local signer binding
    /// and queue budgeting, then deliberately performs no socket I/O.
    /// Reachability is transient and cannot invalidate committed outbox bytes.
    pub fn validate_durable(
        &mut self,
        store: &mut NativeRuntimeStore,
        durable: &DurableRuntimeFrame,
    ) -> Result<PublicationReport, RuntimeTransportError> {
        let prepared = self.prepare_durable(store, durable)?;
        Ok(PublicationReport {
            durable_height: durable.height(),
            rows_published: prepared.row_count - prepared.held.len(),
            rows_pending: prepared.held.len(),
            targets_pending: prepared.held_targets.len(),
            bytes_pending: prepared.held_bytes,
            envelopes_published: prepared.envelopes.len(),
            durable_bytes: prepared.bytes,
            reconnects: 0,
            ..PublicationReport::default()
        })
    }

    fn prepare_durable(
        &mut self,
        store: &mut NativeRuntimeStore,
        durable: &DurableRuntimeFrame,
    ) -> Result<PreparedEnvelopeBatch, RuntimeTransportError> {
        let rows = store.publication_outputs(durable)?;
        let mut prepared =
            self.prepare_rows(rows.as_ref(), durable.take_resident_output_values())?;
        prepared.bind_publication_frame(durable.height(), durable.timestamp());
        Ok(prepared)
    }

    fn prepare_rows(
        &self,
        rows: &[Vec<u8>],
        values: Option<Vec<serde_json::Value>>,
    ) -> Result<PreparedEnvelopeBatch, RuntimeTransportError> {
        let prepared = match values {
            Some(values) => prepare_envelopes_from_values(
                &self.source_runtime_id,
                rows,
                values,
                &self.config.local_entity_signers,
                self.config.max_envelope_rows,
                self.config
                    .max_plaintext_bytes
                    .min(self.config.max_queue_bytes),
            )?,
            None => prepare_envelopes(
                &self.source_runtime_id,
                rows,
                &self.config.local_entity_signers,
                self.config.max_envelope_rows,
                self.config
                    .max_plaintext_bytes
                    .min(self.config.max_queue_bytes),
            )?,
        };
        self.check_envelopes(&prepared)?;
        Ok(prepared)
    }

    fn ensure_queue_capacity(
        &self,
        prepared: &PreparedEnvelopeBatch,
    ) -> Result<(), RuntimeTransportError> {
        let rows = self
            .pending_rows
            .checked_add(prepared.row_count)
            .ok_or(RuntimeTransportError::Config("queue-row-overflow"))?;
        let bytes = self
            .pending_bytes
            .checked_add(prepared.bytes)
            .ok_or(RuntimeTransportError::Config("queue-byte-overflow"))?;
        if rows > self.config.max_queue_rows || bytes > self.config.max_queue_bytes {
            return Err(RuntimeTransportError::Queue { rows, bytes });
        }
        Ok(())
    }

    fn stage(&mut self, prepared: PreparedEnvelopeBatch) -> Result<(), RuntimeTransportError> {
        for envelope in prepared.envelopes {
            let target = envelope.target_runtime_id.clone();
            if !self.pending.contains_key(&target) {
                self.pending.insert(target.clone(), VecDeque::new());
                self.target_order.push_back(target.clone());
            }
            self.pending_rows = self
                .pending_rows
                .checked_add(envelope.row_count)
                .ok_or(RuntimeTransportError::Config("queue-row-overflow"))?;
            self.pending_bytes = self
                .pending_bytes
                .checked_add(envelope.durable_bytes)
                .ok_or(RuntimeTransportError::Config("queue-byte-overflow"))?;
            self.pending
                .get_mut(&target)
                .ok_or(RuntimeTransportError::Config("target-queue-missing"))?
                .push_back(envelope);
        }
        Ok(())
    }

    pub(crate) fn retry_pending(&mut self) -> Result<PublicationReport, RuntimeTransportError> {
        let mut report = PublicationReport {
            durable_height: self.last_staged_height.unwrap_or(0),
            ..PublicationReport::default()
        };
        self.flush_pending(&mut report)?;
        Ok(report)
    }

    fn retry_due(&self, target: &str) -> Result<bool, RuntimeTransportError> {
        match self.retry_after.get(target) {
            None => Ok(true),
            Some(RetryAfter::Write(at)) => Ok(Instant::now() >= *at),
            Some(RetryAfter::Dial(at)) => {
                Ok(Instant::now() >= *at || self.inbound.has_open(target)?)
            }
        }
    }

    fn flush_pending(
        &mut self,
        report: &mut PublicationReport,
    ) -> Result<(), RuntimeTransportError> {
        self.collect_inbound_completions(report)?;
        let mut blocked = BTreeSet::new();
        loop {
            let targets = self.target_order.len();
            let mut batch = Vec::with_capacity(targets);
            for _ in 0..targets {
                let target = self
                    .target_order
                    .pop_front()
                    .ok_or(RuntimeTransportError::Config("target-order-missing"))?;
                let retry_ready = !blocked.contains(&target)
                    && !self.in_flight.contains_key(&target)
                    && self.retry_due(&target)?;
                let envelope = retry_ready
                    .then(|| self.pending.get_mut(&target).and_then(VecDeque::pop_front))
                    .flatten();
                if let Some(envelope) = envelope {
                    batch.push((target, envelope));
                } else {
                    self.finish_target(target);
                }
            }
            if batch.is_empty() {
                break;
            }
            for (target, envelope) in batch {
                let (reconnects, queued) = self.queue_envelope(envelope);
                let (envelope, result) = match queued {
                    QueueOwnedResult::Queued { envelope } => {
                        if self
                            .in_flight
                            .insert(
                                target,
                                InFlightEnvelope {
                                    positions: Some(envelope.row_positions.clone()),
                                    envelope,
                                    reconnects,
                                },
                            )
                            .is_some()
                        {
                            return Err(RuntimeTransportError::Config(
                                "target-in-flight-duplicate",
                            ));
                        }
                        continue;
                    }
                    QueueOwnedResult::Missing(envelope) => (
                        envelope,
                        Err(RuntimeTransportError::Inbound(
                            "session-closed-before-queue".into(),
                        )),
                    ),
                    QueueOwnedResult::Rejected { envelope, error } => (envelope, Err(error)),
                    QueueOwnedResult::Deferred(envelope) => (envelope, Ok(())),
                };
                match result {
                    Ok(()) => {
                        self.pending
                            .get_mut(&target)
                            .ok_or(RuntimeTransportError::Config("target-queue-lost"))?
                            .push_front(envelope);
                        blocked.insert(target.clone());
                    }
                    Err(error) => {
                        self.retain_failed(&target, envelope, &error)?;
                        blocked.insert(target.clone());
                    }
                }
                self.finish_target(target);
            }
        }
        report.targets_pending = self.target_count();
        report.rows_pending =
            self.pending_rows + self.deferred.positions.len() + self.held.positions.len();
        report.bytes_pending = self.pending_bytes + self.deferred.bytes + self.held.bytes;
        report.failed_targets = self.last_errors.keys().cloned().collect();
        Ok(())
    }

    fn collect_inbound_completions(
        &mut self,
        report: &mut PublicationReport,
    ) -> Result<(), RuntimeTransportError> {
        while let Ok(completion) = self.inbound_completion_rx.try_recv() {
            let target = completion.envelope.target_runtime_id.clone();
            let in_flight = self
                .in_flight
                .remove(&target)
                .ok_or(RuntimeTransportError::Config("target-in-flight-missing"))?;
            drop(completion.envelope);
            match completion.result {
                Ok(()) => self.finish_published(
                    report,
                    &target,
                    &in_flight.envelope,
                    in_flight.reconnects,
                )?,
                Err(error) => {
                    if let Some(positions) = in_flight.positions {
                        let mut envelope = Arc::try_unwrap(in_flight.envelope)
                            .expect("reactor drops envelope before reporting completion");
                        envelope.row_positions = positions;
                        self.retain_failed(&target, envelope, &error)?;
                    } else {
                        self.pending_rows -= in_flight.envelope.row_count;
                        self.pending_bytes -= in_flight.envelope.durable_bytes;
                    }
                }
            }
            self.finish_target(target);
        }
        Ok(())
    }

    fn finish_published(
        &mut self,
        report: &mut PublicationReport,
        target: &str,
        envelope: &OutboundEnvelope,
        reconnects: usize,
    ) -> Result<(), RuntimeTransportError> {
        report.reconnects = report
            .reconnects
            .checked_add(reconnects)
            .ok_or(RuntimeTransportError::Config("report-reconnect-overflow"))?;
        report.rows_published = report
            .rows_published
            .checked_add(envelope.row_count)
            .ok_or(RuntimeTransportError::Config("report-row-overflow"))?;
        report.envelopes_published = report
            .envelopes_published
            .checked_add(1)
            .ok_or(RuntimeTransportError::Config("report-envelope-overflow"))?;
        self.total_rows_published = self
            .total_rows_published
            .checked_add(envelope.row_count)
            .ok_or(RuntimeTransportError::Config("total-row-overflow"))?;
        self.total_envelopes_published = self
            .total_envelopes_published
            .checked_add(1)
            .ok_or(RuntimeTransportError::Config("total-envelope-overflow"))?;
        self.pending_rows -= envelope.row_count;
        self.pending_bytes -= envelope.durable_bytes;
        self.retry_after.remove(target);
        self.last_errors.remove(target);
        Ok(())
    }

    fn retain_failed(
        &mut self,
        target: &str,
        envelope: OutboundEnvelope,
        error: &RuntimeTransportError,
    ) -> Result<(), RuntimeTransportError> {
        self.pending
            .get_mut(target)
            .ok_or(RuntimeTransportError::Config("target-queue-lost"))?
            .push_front(envelope);
        self.last_errors.insert(target.into(), error.to_string());
        let deadline = Instant::now() + TARGET_RETRY_BACKOFF;
        let after = match error {
            RuntimeTransportError::ReconnectExhausted { .. } => RetryAfter::Dial(deadline),
            _ => RetryAfter::Write(deadline),
        };
        self.retry_after.insert(target.into(), after);
        Ok(())
    }

    fn finish_target(&mut self, target: String) {
        if self
            .pending
            .get(&target)
            .is_some_and(|queue| queue.is_empty())
            && !self.in_flight.contains_key(&target)
        {
            self.pending.remove(&target);
            self.retry_after.remove(&target);
            self.last_errors.remove(&target);
        } else {
            self.target_order.push_back(target);
        }
    }

    pub fn set_delivery_ready(&mut self, ready: bool) -> Result<(), RuntimeTransportError> {
        self.inbound.set_delivery_ready(ready)
    }

    pub fn backlog(&self) -> PublicationBacklog {
        PublicationBacklog {
            targets: self.target_count(),
            rows: self.pending_rows + self.deferred.positions.len() + self.held.positions.len(),
            bytes: self.pending_bytes + self.deferred.bytes + self.held.bytes,
            failures: self.last_errors.clone(),
            total_rows_published: self.total_rows_published,
            total_envelopes_published: self.total_envelopes_published,
        }
    }

    fn queue_envelope(&self, envelope: OutboundEnvelope) -> (usize, QueueOwnedResult) {
        let queued = self
            .inbound
            .queue_owned_if_open(envelope, &self.inbound_completion_tx);
        let QueueOwnedResult::Missing(envelope) = queued else {
            return (0, queued);
        };
        match self.connect_target(&envelope.target_runtime_id) {
            Ok(reconnects) => (
                reconnects,
                self.inbound
                    .queue_owned_if_open(envelope, &self.inbound_completion_tx),
            ),
            Err(error) => (0, QueueOwnedResult::Rejected { envelope, error }),
        }
    }

    fn connect_target(&self, target: &str) -> Result<usize, RuntimeTransportError> {
        let mut reconnects = 0;
        let mut last_error = String::new();
        for attempt in 0..=self.config.reconnect_attempts {
            if self.inbound.has_open(target)? {
                return Ok(reconnects);
            }
            if attempt > 0 {
                reconnects += 1;
            }
            match self.connect(target) {
                Ok(()) => return Ok(reconnects),
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(RuntimeTransportError::ReconnectExhausted {
            target: target.into(),
            attempts: self.config.reconnect_attempts + 1,
            last: last_error,
        })
    }

    fn connect(&self, target: &str) -> Result<(), RuntimeTransportError> {
        let session = DirectSession::connect(SessionConfig {
            url: self.config.routes.url(target)?,
            target_runtime_id: target,
            source_runtime_id: &self.source_runtime_id,
            source_seed: &self.config.source_seed,
            source_signer_id: &self.config.source_signer_id,
            identity: &self.identity,
            io_timeout: self.config.io_timeout,
            max_message_bytes: self.config.max_message_bytes,
        })?;
        self.inbound.adopt_outgoing(session)
    }
}

fn validate_config(config: &DirectOutboxPublisherConfig) -> Result<(), RuntimeTransportError> {
    if config.source_signer_id.trim().is_empty() {
        return Err(RuntimeTransportError::Config("signer-id"));
    }
    if config.max_queue_rows == 0
        || config.max_queue_bytes == 0
        || config.max_envelope_rows == 0
        || config.max_plaintext_bytes == 0
        || config.max_message_bytes == 0
        || config.io_timeout.is_zero()
    {
        return Err(RuntimeTransportError::Config("limits"));
    }
    if config.max_envelope_rows > config.max_queue_rows
        || config.max_plaintext_bytes > config.max_message_bytes
    {
        return Err(RuntimeTransportError::Config("limit-order"));
    }
    Ok(())
}

#[path = "publisher/snapshot.rs"]
mod snapshot;

#[cfg(test)]
#[path = "publisher/snapshot_tests.rs"]
mod snapshot_tests;
