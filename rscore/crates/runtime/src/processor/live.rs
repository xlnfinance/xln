//! Single-writer live Runtime service.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::j_watcher::JsonRpc;
use serde_json::Value;
use thiserror::Error;

use crate::j_submit::reveal_carrier::{RevealCarrier, RevealRegistry};
use crate::j_submit::{
    DurableEntityRegistryActionAttempt, DurableGovernanceAttempt, DurableJAttempt,
    DurableJSubmitAttempt, EntityRegistryActionResultData, EntityRegistryActionResultOutcome,
    GovernanceResultData, GovernanceResultOutcome, JAdapterFailure, JMaintenanceIntent,
    JSubmitConfig, JSubmitError, JSubmitOutcome, JSubmitResultData, JSubmitResultOutcome,
    JSubmitter, PayerNonce, decode_pending_j_submit_attempts, is_superseded_batch,
    superseded_batch_wires,
};
use crate::transport::{
    DirectRuntimeIngress, DirectRuntimeIngressMetrics, InboundEntityInputs, InboundRuntimeEvent,
    PublicationBacklog, RuntimeTransportError,
};
use crate::{EntityInfraMaterializer, RuntimeEntityInput, RuntimeLiveInput};
use crate::{HttpJsonRpc, RuntimeTx};
use ethabi::ethereum_types::U256;
use xln_rscore_batch::{AccountId, ResidentAccountStatusView};
use xln_rscore_engine::TokenId;
use xln_rscore_engine::cross_j_route::{carry_after, pull_window_end};
use xln_rscore_entity_kernel::{RevealCarry, TIMESTAMP_DRIFT_MS};

use super::{DurableRuntimeProcessor, DurableRuntimeProcessorError, RuntimeProcessReport};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_INBOUND_EVENTS_PER_POLL: usize = 64;
/// TypeScript `LIMITS.MAX_PENDING_NETWORK_OUTPUTS`.
const MAX_PENDING_NETWORK_OUTPUTS: usize = 10_000;
/// TypeScript `OUTBOX_BACKPRESSURE_EXEMPT_TXS`.
const OUTBOX_BACKPRESSURE_EXEMPT_TXS: [&str; 13] = [
    "scheduledWake",
    "proposeAccountsNow",
    "accountInput",
    "j_event",
    "j_anchor",
    "processHtlcTimeouts",
    "prepareDispute",
    "disputeStart",
    "disputeFinalize",
    "j_broadcast",
    "j_rebroadcast",
    "j_abort_sent_batch",
    "j_clear_batch",
];

#[path = "startup/readiness.rs"]
mod startup;
#[path = "startup/metadata.rs"]
mod startup_metadata;
#[path = "live/watching.rs"]
mod watching;
use watching::{LiveJWatcher, capture_startup_targets, live_j_watchers};

fn remaining_frame_delay(delay: Duration, started: Option<Instant>, now: Instant) -> Duration {
    started
        .map(|started| delay.saturating_sub(now.saturating_duration_since(started)))
        .unwrap_or_default()
}
/// Owns the authenticated socket queue, the one durable Runtime writer and
/// the Entity infrastructure materializer. Transport threads can only enqueue;
/// this object is the sole mutation path into R/E/A state.
pub struct ResidentRuntimeService {
    processor: DurableRuntimeProcessor,
    ingress: DirectRuntimeIngress,
    materializer: Box<dyn EntityInfraMaterializer>,
    held_inbound: VecDeque<InboundEntityInputs>,
    pending_runtime_txs: VecDeque<RuntimeTx>,
    /// Socket completions can arrive between Runtime frames. Carry only their
    /// transient telemetry into the next frame report; publication ordering
    /// and retry ownership remain entirely inside `DirectOutboxPublisher`.
    deferred_publication: DeferredPublicationTelemetry,
    j_submit_operator_key: Option<[u8; 32]>,
    reveal_carrier: RevealCarrier,
    j_watchers: VecDeque<LiveJWatcher>,
    /// Process-local scheduler state. Persisting wall-clock progress would add
    /// a second recovery authority beside the WAL; only Runtime config belongs
    /// in durable state.
    last_live_frame_started_at: Option<Instant>,
    delivery_ready: bool,
}

#[derive(Default)]
struct DeferredPublicationTelemetry {
    outputs: usize,
    envelopes: usize,
    bytes: usize,
}

impl DeferredPublicationTelemetry {
    fn add(&mut self, report: RuntimeProcessReport) -> Result<(), ResidentRuntimeServiceError> {
        self.outputs = self
            .outputs
            .checked_add(report.outputs_published)
            .ok_or(DurableRuntimeProcessorError::ReportOverflow)?;
        self.envelopes = self
            .envelopes
            .checked_add(report.envelopes_published)
            .ok_or(DurableRuntimeProcessorError::ReportOverflow)?;
        self.bytes = self
            .bytes
            .checked_add(report.durable_bytes_published)
            .ok_or(DurableRuntimeProcessorError::ReportOverflow)?;
        Ok(())
    }

    fn merge_into(
        &mut self,
        report: &mut RuntimeProcessReport,
    ) -> Result<(), ResidentRuntimeServiceError> {
        report.outputs_published = report
            .outputs_published
            .checked_add(self.outputs)
            .ok_or(DurableRuntimeProcessorError::ReportOverflow)?;
        report.envelopes_published = report
            .envelopes_published
            .checked_add(self.envelopes)
            .ok_or(DurableRuntimeProcessorError::ReportOverflow)?;
        report.durable_bytes_published = report
            .durable_bytes_published
            .checked_add(self.bytes)
            .ok_or(DurableRuntimeProcessorError::ReportOverflow)?;
        *self = Self::default();
        Ok(())
    }
}

impl ResidentRuntimeService {
    pub fn new(
        processor: DurableRuntimeProcessor,
        ingress: DirectRuntimeIngress,
        materializer: Box<dyn EntityInfraMaterializer>,
    ) -> Result<Self, ResidentRuntimeServiceError> {
        let mut service = Self::new_without_pending_guard(processor, ingress, materializer)?;
        if !recover_pending_j_actions(service.processor.replica()?)?.is_empty() {
            return Err(ResidentRuntimeServiceError::JSubmit(
                "PENDING_ATTEMPT_WITHOUT_OPERATOR_KEY".into(),
            ));
        }
        service.refresh_startup_readiness()?;
        Ok(service)
    }

    /// Production constructor. The Entity signer key is the same operator-key
    /// policy used by TS; no environment-only second key or sidecar exists.
    pub fn new_with_j_submit_key(
        processor: DurableRuntimeProcessor,
        ingress: DirectRuntimeIngress,
        materializer: Box<dyn EntityInfraMaterializer>,
        operator_private_key: [u8; 32],
    ) -> Result<Self, ResidentRuntimeServiceError> {
        let mut service = Self::new_without_pending_guard(processor, ingress, materializer)?;
        service.j_submit_operator_key = Some(operator_private_key);
        let pending = recover_pending_j_actions(service.processor.replica()?)?;
        service.execute_committed_j_attempts(pending)?;
        service.refresh_startup_readiness()?;
        Ok(service)
    }

    fn new_without_pending_guard(
        mut processor: DurableRuntimeProcessor,
        ingress: DirectRuntimeIngress,
        materializer: Box<dyn EntityInfraMaterializer>,
    ) -> Result<Self, ResidentRuntimeServiceError> {
        processor
            .validate_live_token_catalogs()
            .map_err(ResidentRuntimeServiceError::JWatcher)?;
        let replica = processor.replica()?;
        let durable_runtime_id = replica.durable.runtime_id();
        if ingress.runtime_id() != durable_runtime_id {
            return Err(ResidentRuntimeServiceError::RuntimeId {
                durable: durable_runtime_id.into(),
                ingress: ingress.runtime_id().into(),
            });
        }
        let mut j_watchers = live_j_watchers(&mut processor, &BTreeSet::new())?;
        capture_startup_targets(&mut j_watchers)?;
        processor.attach_inbound_sessions(ingress.sessions());
        // A crash can happen after fsync but before the best-effort socket
        // write. There is intentionally no transport receipt or delivered
        // marker: replay every durable outbox row from the checkpoint floor
        // before accepting new input and let bilateral Account consensus
        // de-duplicate an exact resend.
        let retried = processor.retry_publication()?;
        let mut deferred_publication = DeferredPublicationTelemetry::default();
        if let Some(report) = retried {
            deferred_publication.add(report)?;
        }
        Ok(Self {
            processor,
            ingress,
            materializer,
            held_inbound: VecDeque::new(),
            pending_runtime_txs: VecDeque::new(),
            deferred_publication,
            j_submit_operator_key: None,
            reveal_carrier: RevealCarrier::new(),
            j_watchers,
            last_live_frame_started_at: None,
            delivery_ready: false,
        })
    }

    // Insert inside ResidentRuntimeService, adjacent to process_local_entity_inputs.
    // Caller is the authenticated process adapter after command frontier admission.
    pub fn process_adapter_entity_inputs(
        &mut self,
        entity_inputs: Vec<RuntimeEntityInput>,
        marker: crate::RuntimeAdapterCommandMarker,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        if !self.delivery_ready {
            return Err(ResidentRuntimeServiceError::JWatcher(
                "STARTUP_CATCHUP_PENDING".into(),
            ));
        }
        self.wait_for_live_frame_slot()?;
        let frame_started = Instant::now();
        self.pending_runtime_txs
            .push_back(RuntimeTx::RecordRuntimeAdapterCommand(marker));
        let report = self.process_entity_inputs_at(entity_inputs, None, wall_clock_ms()?)?;
        self.note_live_frame(frame_started, report.is_some());
        Ok(report)
    }

    /// Mirrors TS ensureLocalRuntimeOwner: an existing exact Entity/signer is
    /// idempotent, otherwise the canonical import must become durable first.
    /// The caller supplies custody over private IPC, never an unauthenticated RPC.
    pub fn adopt_custody_owner(
        &mut self,
        signer: &str,
        key: [u8; 32],
        entity_seed: &str,
        jurisdiction: Value,
        profile_name: &str,
    ) -> Result<Value, ResidentRuntimeServiceError> {
        let (entity_id, input) =
            crate::custody_owner_import(signer, key, entity_seed, jurisdiction, profile_name)
                .map_err(ResidentRuntimeServiceError::JWatcher)?;
        let owner = crate::RuntimeEntityKey::new(entity_id, signer)
            .map_err(|error| ResidentRuntimeServiceError::JWatcher(error.to_string()))?;
        self.processor
            .install_custody_key(signer, key)
            .map_err(ResidentRuntimeServiceError::JWatcher)?;
        self.sync_committed()?;
        let replica = self.processor.replica()?;
        let created = !replica.state.e_replicas.contains_key(&owner);
        if !created && !replica.e_replicas.contains_key(&owner) {
            return Err(ResidentRuntimeServiceError::JWatcher(
                "BRAINVAULT_OWNER_LIVE_MISSING".into(),
            ));
        }
        if created {
            self.process_custody_import(signer, key, input)?;
            self.sync_committed()?;
        }
        let replica = self.processor.replica()?;
        if !replica.state.e_replicas.contains_key(&owner)
            || !replica.e_replicas.contains_key(&owner)
        {
            return Err(ResidentRuntimeServiceError::JWatcher(
                "BRAINVAULT_OWNER_COMMIT_MISSING".into(),
            ));
        }
        Ok(
            serde_json::json!({"entityId": format!("0x{}", hex::encode(entity_id)),
            "created": created, "height": replica.state.height}),
        )
    }

    /// Caller proves the admin capability before scheduling this operation.
    /// `input` is built from private worker custody and committed J selection.
    /// Public completion still requires sync_committed + resident owner verification.
    pub fn process_custody_import(
        &mut self,
        signer: &str,
        key: [u8; 32],
        input: crate::ImportReplica,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        if !self.delivery_ready {
            return Err(ResidentRuntimeServiceError::JWatcher(
                "STARTUP_CATCHUP_PENDING".into(),
            ));
        }
        self.processor
            .install_custody_key(signer, key)
            .map_err(ResidentRuntimeServiceError::JWatcher)?;
        self.wait_for_live_frame_slot()?;
        let frame_started = Instant::now();
        self.pending_runtime_txs
            .push_back(RuntimeTx::ImportReplica(input));
        let report = self.process_entity_inputs_at(vec![], None, wall_clock_ms()?)?;
        self.note_live_frame(frame_started, report.is_some());
        Ok(report)
    }

    pub fn local_address(&self) -> std::net::SocketAddr {
        self.ingress.local_address()
    }

    pub fn encryption_public_key(&self) -> String {
        self.ingress.encryption_public_key()
    }

    pub fn runtime_id(&self) -> &str {
        self.ingress.runtime_id()
    }

    pub fn delivery_ready(&self) -> bool {
        self.delivery_ready
    }

    pub fn min_frame_delay_ms(&self) -> Result<u64, ResidentRuntimeServiceError> {
        Ok(self
            .processor
            .replica()?
            .durable
            .runtime_config()
            .min_frame_delay_ms)
    }

    pub fn ingress_metrics(&self) -> DirectRuntimeIngressMetrics {
        self.ingress.metrics()
    }

    pub fn last_session_error(&self) -> Option<String> {
        self.ingress.last_session_error()
    }

    pub fn open_runtime_ids(&self) -> Result<Vec<String>, ResidentRuntimeServiceError> {
        self.ingress.open_runtime_ids().map_err(Into::into)
    }

    pub fn processor(&self) -> &DurableRuntimeProcessor {
        &self.processor
    }

    /// Read one exact committed WAL frame for an operator query, never history scans.
    pub fn adapter_storage_head(&mut self) -> Result<Value, ResidentRuntimeServiceError> {
        self.processor.adapter_storage_head().map_err(Into::into)
    }

    pub fn adapter_restore_sources(
        &mut self,
    ) -> Result<crate::restore::NativeConcreteRestoreSources, ResidentRuntimeServiceError> {
        self.processor.adapter_restore_sources().map_err(Into::into)
    }

    pub fn read_durable_frame(
        &mut self,
        height: u64,
    ) -> Result<crate::storage::native::RecoveredWalFrame, ResidentRuntimeServiceError> {
        self.processor
            .read_durable_frame(height)
            .map_err(Into::into)
    }

    pub fn read_account_views(
        &mut self,
        entity_key: &crate::RuntimeEntityKey,
        account_ids: Vec<xln_rscore_batch::AccountId>,
        project: fn(
            &xln_rscore_engine::AccountConsensus,
        )
            -> Result<xln_rscore_protocol::CanonicalValue, xln_rscore_engine::StateError>,
    ) -> Result<
        Vec<(
            xln_rscore_batch::AccountId,
            xln_rscore_protocol::CanonicalValue,
        )>,
        ResidentRuntimeServiceError,
    > {
        self.sync_committed()?;
        self.processor
            .read_account_views(entity_key, account_ids, project)
            .map_err(Into::into)
    }

    pub fn account_status(
        &mut self,
        entity_key: &crate::RuntimeEntityKey,
        account_id: AccountId,
        token_ids: Vec<TokenId>,
    ) -> Result<Option<ResidentAccountStatusView>, ResidentRuntimeServiceError> {
        self.processor
            .account_status(entity_key, account_id, token_ids)
            .map_err(Into::into)
    }

    pub fn publication_backlog(&self) -> PublicationBacklog {
        self.processor.publication_backlog()
    }

    /// Twin of the outbox rule in TypeScript `validateRuntimeInputAdmission`.
    /// Every local command surface calls it before its inputs can enter a
    /// frame. A refusal belongs to that one command and the Runtime keeps
    /// running. Inputs delivered by another Runtime never pass through here.
    pub fn admit_local_entity_inputs(
        &self,
        entity_inputs: &[RuntimeEntityInput],
    ) -> Result<(), String> {
        self.assert_ends_may_be_asked(entity_inputs)?;
        outbox_admission(entity_inputs, || self.publication_backlog().rows)
    }

    /// The person who ends a dispute by hand learns here why it has to wait, before anything is queued. TS
    /// `assertEndMayBeAsked`.
    fn assert_ends_may_be_asked(&self, entity_inputs: &[RuntimeEntityInput]) -> Result<(), String> {
        let replica = self
            .processor
            .replica()
            .map_err(|error| error.to_string())?;
        for input in entity_inputs {
            let input = input.canonical();
            let entity_id = input["entityId"].as_str().unwrap_or_default();
            let held: BTreeSet<_> = replica
                .e_replicas
                .iter()
                .filter(|(key, _)| {
                    entity_id.eq_ignore_ascii_case(&format!("0x{}", hex::encode(key.entity_id)))
                })
                .flat_map(|(_, entity)| &entity.held_ends)
                .collect();
            let txs = input["entityTxs"].as_array().into_iter().flatten();
            let hub = txs
                .flat_map(asked_ends)
                .find(|hub| held.contains(&end_hook(hub)));
            if let Some(hub) = hub {
                return Err(format!(
                    "DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:hub={hub}"
                ));
            }
        }
        Ok(())
    }

    /// Barrier over the pipelined committer: returns once every produced
    /// frame is durable and its publication attempt finished. Callers that
    /// acknowledge a specific commit to an operator use this before replying.
    pub fn sync_committed(
        &mut self,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        let mut report = self.processor.sync_committed()?;
        if let Some(report) = &mut report {
            let attempts = std::mem::take(&mut report.post_commit_j_attempts);
            self.execute_committed_j_attempts(attempts)?;
        }
        Ok(report)
    }

    /// Wait for one authenticated transport batch. A timeout still checks
    /// Account mempools and deterministic scheduled wakes; if neither is due,
    /// no Runtime frame or disk write is produced.
    ///
    /// Ready authenticated messages are coalesced into the largest whole-message
    /// FIFO prefix that fits one Runtime frame. Overflow remains bounded in RAM.
    pub fn process_next(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        self.carry_reveals(wall_clock_ms()?)?;
        let available = self.available_frame_inputs()?;
        self.collect_inbound_until_frame_slot(timeout, available)?;
        let frame_started = Instant::now();
        if let Some(report) = self.poll_and_commit_j_watcher()? {
            self.note_live_frame(frame_started, true);
            self.refresh_startup_readiness()?;
            return Ok(Some(report));
        }
        let (entity_inputs, queued_at) = self.take_frame_inbound()?;
        let report = self.process_entity_inputs_at(entity_inputs, queued_at, wall_clock_ms()?)?;
        self.note_live_frame(frame_started, report.is_some());
        self.refresh_startup_readiness()?;
        Ok(report)
    }

    fn collect_inbound_until_frame_slot(
        &mut self,
        timeout: Duration,
        available: usize,
    ) -> Result<(), ResidentRuntimeServiceError> {
        let now = Instant::now();
        let cadence_wait = self.remaining_live_frame_delay(now)?;
        let first_wait = timeout.max(cadence_wait);
        if self.held_inbound.is_empty()
            && let Some(batch) = self.recv_inbound_batch(first_wait)?
        {
            self.held_inbound.push_back(batch);
        }
        let mut held_inputs = self
            .held_inbound
            .iter()
            .map(|batch| batch.entity_inputs.len())
            .sum::<usize>();
        loop {
            while held_inputs < available
                && let Some(batch) = self.try_recv_inbound_batch()?
            {
                held_inputs = held_inputs.saturating_add(batch.entity_inputs.len());
                self.held_inbound.push_back(batch);
            }
            let remaining = self.remaining_live_frame_delay(Instant::now())?;
            if remaining.is_zero() {
                break;
            }
            if held_inputs >= available {
                std::thread::sleep(remaining);
                continue;
            }
            let Some(batch) = self.recv_inbound_batch(remaining)? else {
                break;
            };
            held_inputs = held_inputs.saturating_add(batch.entity_inputs.len());
            self.held_inbound.push_back(batch);
        }
        Ok(())
    }

    fn remaining_live_frame_delay(
        &self,
        now: Instant,
    ) -> Result<Duration, ResidentRuntimeServiceError> {
        // One formula owns live cadence: Runtime frames start at least the
        // committed delay apart. Frame work consumes that budget, so only the
        // remainder is slept. Completion timestamps, socket quiet gaps and
        // durable timer fields would each create a competing batching policy.
        Ok(remaining_frame_delay(
            Duration::from_millis(self.min_frame_delay_ms()?),
            self.last_live_frame_started_at,
            now,
        ))
    }

    fn wait_for_live_frame_slot(&self) -> Result<(), ResidentRuntimeServiceError> {
        let remaining = self.remaining_live_frame_delay(Instant::now())?;
        if !remaining.is_zero() {
            std::thread::sleep(remaining);
        }
        Ok(())
    }

    fn note_live_frame(&mut self, started: Instant, produced: bool) {
        if produced {
            self.last_live_frame_started_at = Some(started);
        }
    }

    fn recv_inbound_batch(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<InboundEntityInputs>, ResidentRuntimeServiceError> {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(None);
            }
            let Some(event) = self.ingress.recv_event_timeout(remaining)? else {
                return Ok(None);
            };
            if let Some(batch) = self.accept_inbound_event(event)? {
                return Ok(Some(batch));
            }
        }
    }

    fn try_recv_inbound_batch(
        &mut self,
    ) -> Result<Option<InboundEntityInputs>, ResidentRuntimeServiceError> {
        // Invalid peers may keep the socket queue nonempty. Give the writer
        // its frame slot after a bounded scan instead of draining forever.
        for _ in 0..MAX_INBOUND_EVENTS_PER_POLL {
            let Some(event) = self.ingress.try_recv_event()? else {
                return Ok(None);
            };
            if let Some(batch) = self.accept_inbound_event(event)? {
                return Ok(Some(batch));
            }
        }
        Ok(None)
    }

    fn accept_inbound_event(
        &mut self,
        event: InboundRuntimeEvent,
    ) -> Result<Option<InboundEntityInputs>, ResidentRuntimeServiceError> {
        match event {
            InboundRuntimeEvent::EntityInputs(batch) => {
                match self.validate_inbound_batch(&batch) {
                    Ok(()) => Ok(Some(batch)),
                    Err(ResidentRuntimeServiceError::InboundRoute(error)) => {
                        // This is untrusted pre-admission traffic. Reject only
                        // this batch; storage/consensus errors remain fail-stop.
                        eprintln!(
                            "RRS_DIRECT_RUNTIME_OUTPUT_REJECTED:{}",
                            truncate_failure(error.to_string())
                        );
                        Ok(None)
                    }
                    Err(error) => Err(error),
                }
            }
            InboundRuntimeEvent::GossipAnnouncement(gossip) => {
                for profile in gossip.profiles {
                    if let Err(error) = self
                        .processor
                        .admit_authenticated_profile(&gossip.peer_runtime_id, &profile)
                    {
                        self.ingress.note_profile_rejection(&error.to_string());
                    }
                }
                Ok(None)
            }
        }
    }

    fn validate_inbound_batch(
        &self,
        batch: &InboundEntityInputs,
    ) -> Result<(), ResidentRuntimeServiceError> {
        let replica = self.processor.replica()?;
        for input in &batch.entity_inputs {
            let key = crate::RuntimeEntityKey {
                entity_id: *input.entity_id(),
                signer_id: input.signer_id().to_owned(),
            };
            // Address errors belong to the peer, before the durable writer
            // takes ownership. Check committed membership only: a missing live
            // slot for an existing committed owner remains an invariant fault.
            if !replica.state.e_replicas.contains_key(&key) {
                return Err(super::EntityRouteError::InboundEntityOwner {
                    entity_id: format!("0x{}", hex::encode(input.entity_id())),
                    signer_id: input.signer_id().to_owned(),
                }
                .into());
            }
            // The physical envelope is still intact here. Match TS
            // validateEnvelopeEntityInputs: one invalid signed input
            // rejects this whole message before any of it can be queued.
            if let Some(error) = crate::machine::inbound_command_error(replica, input)
                .map_err(DurableRuntimeProcessorError::Machine)?
            {
                return Err(
                    super::EntityRouteError::Transport(RuntimeTransportError::Inbound(format!(
                        "entity-command:{error}"
                    )))
                    .into(),
                );
            }
        }
        let routes = self.processor.entity_routes();
        routes.validate_inbound_runtime_outputs(&batch.peer_runtime_id, &batch.entity_inputs)?;
        let is_local = |entity: &str, signer: &str| {
            replica.state.e_replicas.keys().any(|key| {
                format!("0x{}", hex::encode(key.entity_id)) == entity
                    && key.signer_id.trim().eq_ignore_ascii_case(signer)
            })
        };
        routes.validate_inbound_cross_j(&batch.peer_runtime_id, &batch.entity_inputs, is_local)?;
        Ok(())
    }

    fn available_frame_inputs(&self) -> Result<usize, ResidentRuntimeServiceError> {
        let replica = self.processor.replica()?;
        Ok(replica
            .limits
            .max_mempool_entity_inputs
            .saturating_sub(replica.mempool.entity_input_count()))
    }

    /// Move the largest whole-message FIFO prefix that fits the Runtime
    /// mempool. A transport envelope is never split, and overflow remains in
    /// the bounded RAM queue for the next durable frame.
    fn take_frame_inbound(
        &mut self,
    ) -> Result<(Vec<RuntimeEntityInput>, Option<u64>), ResidentRuntimeServiceError> {
        let available = self.available_frame_inputs()?;
        Ok(coalesce_inbound_prefix(&mut self.held_inbound, available))
    }

    /// Deterministic seam used by tests and replayed live traces. `now` is an
    /// external observation; the resolved timestamp is recorded in the WAL.
    pub fn process_batch_at(
        &mut self,
        batch: Option<InboundEntityInputs>,
        now: u64,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        if let Some(batch) = batch.as_ref() {
            self.validate_inbound_batch(batch)?;
        }
        let queued_at = batch.as_ref().and_then(|batch| batch.ingress_timestamp);
        let entity_inputs = batch.map(|batch| batch.entity_inputs).unwrap_or_default();
        self.process_entity_inputs_at(entity_inputs, queued_at, now)
    }

    /// Commit locally submitted Entity inputs through the same live
    /// reducer -> WAL fsync -> publication path as authenticated socket
    /// ingress. The process-local result remains transient; command ids are
    /// never copied into Runtime state or storage.
    pub fn process_local_entity_inputs(
        &mut self,
        entity_inputs: Vec<RuntimeEntityInput>,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        if !self.delivery_ready {
            return Err(ResidentRuntimeServiceError::JWatcher(
                "STARTUP_CATCHUP_PENDING".into(),
            ));
        }
        self.wait_for_live_frame_slot()?;
        let frame_started = Instant::now();
        let report = self.process_entity_inputs_at(entity_inputs, None, wall_clock_ms()?)?;
        self.note_live_frame(frame_started, report.is_some());
        Ok(report)
    }

    /// Unpaced deterministic seam. Replay and tests supply the exact external
    /// timestamp and must never inherit live wall-clock scheduling.
    pub fn process_local_entity_inputs_at(
        &mut self,
        entity_inputs: Vec<RuntimeEntityInput>,
        now: u64,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        self.process_entity_inputs_at(entity_inputs, None, now)
    }

    fn process_entity_inputs_at(
        &mut self,
        entity_inputs: Vec<RuntimeEntityInput>,
        queued_at: Option<u64>,
        now: u64,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        if let Some(report) = self.processor.retry_publication()? {
            self.deferred_publication.add(report)?;
        }
        self.hold_ends(now)?;
        let previous = self.processor.replica()?.state.timestamp;
        let queued_at = queued_at.unwrap_or(now);
        let timestamp = resolve_live_timestamp(previous, queued_at, now)?;
        let mut runtime_txs = self.pending_runtime_txs.drain(..).collect::<Vec<_>>();
        if let Some(operator_key) = self.j_submit_operator_key.as_ref() {
            let due = crate::j_submit::lifecycle::collect_due_j_submit_retries(
                self.processor.replica()?,
                timestamp,
                &runtime_txs,
                &entity_inputs,
            )
            .map_err(|error| ResidentRuntimeServiceError::JSubmit(error.to_string()))?;
            runtime_txs.extend(due);
            let barriers = crate::j_submit::provider_lifecycle::collect_due_registry_barriers(
                self.processor.replica()?,
                timestamp,
                &runtime_txs,
                |signer| xln_rscore_crypto::address_of_private_key(operator_key) == Some(signer),
            )
            .map_err(|error| ResidentRuntimeServiceError::JSubmit(error.to_string()))?;
            runtime_txs.extend(barriers);
        }
        let profile_identity = crate::signed_profile::ProfileTransportIdentity {
            runtime_id: self.runtime_id().to_string(),
            runtime_encryption_public_key: self.encryption_public_key(),
            ws_url: format!("ws://{}/ws", self.local_address()),
        };
        self.materializer.set_paybook_reachability(
            self.processor.entity_routes(),
            self.ingress.sessions(),
            profile_identity,
        );
        let result = self.processor.process_live(
            RuntimeLiveInput {
                runtime_txs,
                entity_inputs,
                timestamp,
            },
            self.materializer.as_mut(),
        );
        self.materializer.clear_paybook_reachability();
        let mut report = result?;
        let attempts = std::mem::take(&mut report.post_commit_j_attempts);
        self.execute_committed_j_attempts(attempts)?;
        // A frame happened iff the projector produced commitments; with the
        // pipelined committer, `durable_height` names the previous frame's
        // completed commit, not this one.
        if report.commitments.is_none() {
            return Ok(None);
        }
        self.deferred_publication.merge_into(&mut report)?;
        Ok(Some(report))
    }

    fn execute_committed_j_attempts(
        &mut self,
        attempts: Vec<DurableJAttempt>,
    ) -> Result<(), ResidentRuntimeServiceError> {
        if attempts.is_empty() {
            return Ok(());
        }
        for attempt in attempts {
            match attempt {
                DurableJAttempt::ScheduleRuntimeTx(tx) => self.pending_runtime_txs.push_back(tx),
                DurableJAttempt::Batch(attempt) => {
                    // A recovered outbox can predate signing. The committed result
                    // journal retires the attempt regardless of its raw bytes.
                    if crate::j_submit::lifecycle::prepared_attempt_completed(
                        self.processor.replica()?,
                        &attempt,
                    ) {
                        continue;
                    }
                    let operator_key = self.j_submit_operator_key.ok_or_else(|| {
                        ResidentRuntimeServiceError::JSubmit("OPERATOR_KEY_MISSING".into())
                    })?;
                    let response_deadline = next_response_deadline(&mut self.processor, &attempt)?;
                    let awaited =
                        awaited_reveal(&mut self.processor, &self.reveal_carrier, &attempt)?;
                    let result = submit_committed_attempt(
                        self.processor.replica()?,
                        operator_key,
                        &attempt,
                        &self.pending_runtime_txs,
                        response_deadline,
                        awaited,
                    );
                    self.pending_runtime_txs.push_back(result);
                }
                DurableJAttempt::EntityRegistry(attempt) => {
                    let operator_key = self.j_submit_operator_key.ok_or_else(|| {
                        ResidentRuntimeServiceError::JSubmit("OPERATOR_KEY_MISSING".into())
                    })?;
                    let result = submit_committed_provider_attempt(
                        self.processor.replica()?,
                        operator_key,
                        &attempt,
                    );
                    self.pending_runtime_txs
                        .push_back(RuntimeTx::RecordEntityRegistryActionSubmitResult(result));
                }
                DurableJAttempt::Governance(attempt) => {
                    let operator_key = self.j_submit_operator_key.ok_or_else(|| {
                        ResidentRuntimeServiceError::JSubmit("OPERATOR_KEY_MISSING".into())
                    })?;
                    let result = submit_committed_governance_attempt(
                        self.processor.replica()?,
                        operator_key,
                        &attempt,
                    );
                    self.pending_runtime_txs
                        .push_back(RuntimeTx::RecordGovernanceJSubmitResult(result));
                }
                DurableJAttempt::Maintenance(intent) => {
                    let operator_key = self.j_submit_operator_key.ok_or_else(|| {
                        ResidentRuntimeServiceError::JSubmit("OPERATOR_KEY_MISSING".into())
                    })?;
                    // It has no Entity result to journal, so a failed one is the operator's to
                    // retry. TS `queueKnownFailure`: an RPC error here must not halt the Runtime.
                    let replica = self.processor.replica()?;
                    if let Err(error) = submit_maintenance(replica, operator_key, &intent) {
                        eprintln!("J_MAINTENANCE_FAILED:{intent:?}:{error}");
                    }
                }
            }
        }
        Ok(())
    }

    /// A frame may ask for the end of a dispute, so the ends that would pay too little are marked before it. TS
    /// `listHeldEnds`.
    fn hold_ends(&mut self, now: u64) -> Result<(), ResidentRuntimeServiceError> {
        if !self.reveal_carrier.starts_hold(now) {
            return Ok(());
        }
        let mut held = BTreeMap::<_, BTreeSet<_>>::new();
        for claim in open_reveal_claims(&mut self.processor)? {
            if !claim.awaits_fill(&self.reveal_carrier, now / 1_000) {
                continue;
            }
            if let Err(error) = &claim.slot {
                let entity_id = hex::encode(claim.entity_id);
                eprintln!("REVEAL_CLAIM_UNREADABLE:0x{entity_id}:{error}");
            }
            let ends = held.entry(claim.entity_id).or_default();
            if let Some(hub) = claim.hub {
                ends.insert(end_hook(&format!("0x{}", hex::encode(hub))));
                continue;
            }
            // It could belong to any dispute of this Entity.
            for (key, slot) in &self.processor.replica()?.state.e_replicas {
                let crontab = slot.entity.crontab.iter();
                let hooks = crontab.flat_map(|crontab| crontab.hooks.iter());
                let all = hooks
                    .filter(|(id, _)| key.entity_id == claim.entity_id && id.starts_with(END_HOOK));
                ends.extend(all.map(|(id, _)| id.to_string()));
            }
        }
        self.processor.hold_ends(held).map_err(Into::into)
    }

    /// Beside the frame loop: it needs nothing but committed state, so it also runs while a
    /// jurisdiction catches up. Only a fault of this Runtime itself leaves it as an error.
    fn carry_reveals(&mut self, now: u64) -> Result<(), ResidentRuntimeServiceError> {
        let Some(operator_key) = self.j_submit_operator_key else {
            return Ok(());
        };
        // One transaction a turn, on the thread that also signs and sends the batches.
        if let Some((carry, registration)) = self.reveal_carrier.next_finding() {
            if let Some(report) = self.sync_committed()? {
                self.deferred_publication.add(report)?;
            }
            let replica = self.processor.replica()?;
            let sent = reveal_stack(replica, &carry.target, operator_key).and_then(|chain| {
                let (rpc, config, _) = chain;
                let queued = &self.pending_runtime_txs;
                let signed = signed_nonces(replica, queued, config.chain_id, &operator_key)?;
                JSubmitter::new(&rpc, config)?.submit_target_reveal(&registration, &signed)
            });
            self.reveal_carrier.finish(&carry, sent);
        }
        if !self.reveal_carrier.starts_scan(now) {
            return Ok(());
        }
        let due = due_reveal_carries(&mut self.processor, now / 1_000)?;
        let replica = self.processor.replica()?;
        self.reveal_carrier.scan(due, now, |stack| {
            let (rpc, config, confirmation_depth) = reveal_stack(replica, stack, operator_key)?;
            Ok(RevealRegistry {
                rpc,
                depository: config.depository_address,
                confirmation_depth,
            })
        });
        Ok(())
    }

    pub fn shutdown(&mut self) -> Result<(), ResidentRuntimeServiceError> {
        self.ingress.shutdown()?;
        Ok(())
    }
}

const AWAITS_OWN_REVEAL: &str = "DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL";

const END_HOOK: &str = "dispute-deadline:";

fn end_hook(hub: &str) -> String {
    format!("{END_HOOK}{hub}")
}

/// The disputes that a request ends. On a board the person proposes it, and the others only approve what was final by
/// then. TS `listAskedEnds`.
fn asked_ends(tx: &Value) -> Vec<String> {
    let data = &tx["data"];
    let inner = match tx["type"].as_str() {
        Some("disputeFinalize") => {
            let hub = data["counterpartyEntityId"].as_str();
            return hub.map(str::to_lowercase).into_iter().collect();
        }
        Some("entityCommand") => &data["txs"],
        Some("propose") if data["action"]["type"] == "entity_transaction" => {
            &data["action"]["data"]["txs"]
        }
        _ => return Vec::new(),
    };
    let inner = inner.as_array().into_iter().flatten();
    inner.flat_map(asked_ends).collect()
}

/// An open swap that pays a local Entity in a Target dispute.
struct OpenClaim {
    entity_id: [u8; 32],
    /// None if its route cannot name it.
    hub: Option<[u8; 32]>,
    /// What to copy, and when the dispute started.
    slot: Result<(RevealCarry, u64), String>,
}

impl OpenClaim {
    /// What cannot be read holds its own dispute and nothing else. Only a route without a hub, which no State takes, holds
    /// every end of its Entity.
    fn awaits_fill(&self, carrier: &RevealCarrier, now_seconds: u64) -> bool {
        match &self.slot {
            Ok((carry, started_at)) => carrier.awaits_fill(carry, *started_at, now_seconds),
            Err(_) => true,
        }
    }
}

/// The hub pays there, so it has none: if the payer waited for a copy too, a user who never copies would keep its
/// dispute open for ever.
fn open_reveal_claims(
    processor: &mut DurableRuntimeProcessor,
) -> Result<Vec<OpenClaim>, ResidentRuntimeServiceError> {
    let mut open = Vec::new();
    for (key, slot) in &processor.replica()?.state.e_replicas {
        let swaps = xln_rscore_entity_kernel::open_target_swaps(&slot.entity);
        open.extend(swaps.into_iter().map(|swap| (key.clone(), swap)));
    }
    let mut claims = Vec::new();
    for (key, (hub, carry)) in open {
        let started_at = match hub {
            Some(hub) => dispute_start(processor, &key, hub),
            None => Err("CROSS_J_TARGET_HUB".into()),
        };
        let slot = match (carry, started_at) {
            (_, Ok(None)) => continue,
            (Ok(carry), Ok(Some(started_at))) => Ok((carry, started_at)),
            (Err(error), _) => Err(error.to_string()),
            (_, Err(error)) => Err(error),
        };
        claims.push(OpenClaim {
            entity_id: key.entity_id,
            hub,
            slot,
        });
    }
    Ok(claims)
}

fn dispute_start(
    processor: &mut DurableRuntimeProcessor,
    key: &crate::RuntimeEntityKey,
    hub: [u8; 32],
) -> Result<Option<u64>, String> {
    let fields = processor
        .account_envelope_fields(key, AccountId::from_bytes(hub))
        .map_err(|error| error.to_string())?;
    Ok(fields.iter().flatten().find_map(|(name, dispute)| {
        dispute
            .u64_field("disputeStartTimestamp")
            .filter(|start| name == "activeDispute" && *start > 0)
    }))
}

/// The claims whose Source window is over by the clock of this machine.
fn due_reveal_carries(
    processor: &mut DurableRuntimeProcessor,
    now_seconds: u64,
) -> Result<BTreeSet<RevealCarry>, ResidentRuntimeServiceError> {
    let claims = open_reveal_claims(processor)?.into_iter();
    let due = claims
        .filter_map(|claim| claim.slot.ok())
        .filter(|(_, started_at)| now_seconds > carry_after(*started_at));
    Ok(due.map(|(carry, _)| carry).collect())
}

/// The last guard: the swap that holds this batch back. A body without clauses reads no slot. The time is the one that
/// the batch was made at, so an end that reads the slot is never taken for one inside the window. TS `findAwaitedReveal`.
fn awaited_reveal(
    processor: &mut DurableRuntimeProcessor,
    carrier: &RevealCarrier,
    attempt: &DurableJSubmitAttempt,
) -> Result<Option<String>, ResidentRuntimeServiceError> {
    let ends = &attempt.sealed.batch.dispute_finalizations;
    let ended: BTreeSet<_> = ends
        .iter()
        .filter(|end| !end.final_proofbody.transformers.is_empty())
        .map(|end| end.counterentity)
        .collect();
    if ended.is_empty() {
        return Ok(None);
    }
    let now_seconds = processor.replica()?.state.timestamp / 1_000;
    let awaited = open_reveal_claims(processor)?.into_iter().find(|claim| {
        claim.entity_id == attempt.sealed.entity_id
            && claim.hub.is_none_or(|hub| ended.contains(&hub))
            && claim.awaits_fill(carrier, now_seconds)
    });
    Ok(awaited.map(|OpenClaim { hub, slot, .. }| {
        let hub = hub.map(hex::encode).unwrap_or_default();
        match slot {
            Ok((carry, _)) => {
                let (ladder_hash, source) = (hex::encode(carry.ladder_hash()), carry.source);
                format!("{AWAITS_OWN_REVEAL}:0x{ladder_hash}:hub=0x{hub}:from={source}")
            }
            Err(error) => format!("{AWAITS_OWN_REVEAL}:{error}:hub=0x{hub}"),
        }
    }))
}

/// The chain that a hash-ladder route names.
fn reveal_stack(
    replica: &crate::RuntimeReplica,
    stack: &str,
    operator_private_key: [u8; 32],
) -> Result<(HttpJsonRpc, JSubmitConfig, u64), JSubmitError> {
    let rows = replica.durable.j_replicas().as_array();
    let found = rows.into_iter().flatten().find_map(|row| {
        let chain = &row[1];
        let depository = chain["contracts"]["depository"].as_str()?;
        let id = format!("stack:{}:{depository}", chain["chainId"]);
        let name = row[0].as_str().filter(|_| id.eq_ignore_ascii_case(stack))?;
        Some((name, chain["watcherConfirmationDepth"].as_u64()))
    });
    let (name, confirmation_depth) =
        found.ok_or(JSubmitError::Transaction("reveal-chain-not-connected"))?;
    let confirmation_depth =
        confirmation_depth.ok_or(JSubmitError::Transaction("reveal-chain-finality-unknown"))?;
    let (rpc, config, _) = live_submit_context(replica, name, operator_private_key)?;
    Ok((rpc, config, confirmation_depth))
}

/// The nonces that this payer has signed for its batches on this chain. The node may not know them
/// yet: a queued wire waits for its frame, and a recorded one may still wait for its broadcast.
fn signed_nonces<'tx>(
    replica: &crate::RuntimeReplica,
    queued: impl IntoIterator<Item = &'tx RuntimeTx>,
    chain_id: u64,
    operator_private_key: &[u8; 32],
) -> Result<BTreeSet<u64>, JSubmitError> {
    let recorded = decode_pending_j_submit_attempts(replica.durable.infrastructure())
        .map_err(|_| JSubmitError::Transaction("pending-outbox"))?;
    // A replaced batch keeps no nonce: its successor takes it, or the node has dropped the wire.
    let recorded = recorded
        .iter()
        .filter(|attempt| !is_superseded_batch(replica, attempt))
        .filter_map(|attempt| attempt.raw_transaction.as_ref());
    let queued = queued.into_iter().filter_map(|tx| match tx {
        RuntimeTx::RecordJPreparedTransaction(data) => Some(&data.raw_transaction),
        _ => None,
    });
    let payer = xln_rscore_crypto::address_of_private_key(operator_private_key);
    let mut nonces = BTreeSet::new();
    // Native TRON transactions have none.
    for raw in recorded.chain(queued).filter(|raw| raw.starts_with("0x02")) {
        let wire = crate::j_submit::prepared_wire::decode_prepared_transaction(raw, false)?;
        if wire.chain_id == Some(chain_id) && Some(wire.signer) == payer {
            nonces.insert(wire.nonce);
        }
    }
    Ok(nonces)
}

fn live_submit_context(
    replica: &crate::RuntimeReplica,
    jurisdiction_name: &str,
    operator_private_key: [u8; 32],
) -> Result<(HttpJsonRpc, JSubmitConfig, [u8; 20]), JSubmitError> {
    let row = replica
        .durable
        .j_replicas()
        .as_array()
        .and_then(|rows| {
            rows.iter().find(|row| {
                row.as_array().is_some_and(|pair| {
                    pair.first().and_then(Value::as_str) == Some(jurisdiction_name)
                })
            })
        })
        .and_then(Value::as_array)
        .and_then(|pair| pair.get(1))
        .and_then(Value::as_object)
        .ok_or(JSubmitError::Transaction("jurisdiction-replica"))?;
    let chain_id = row
        .get("chainId")
        .and_then(Value::as_u64)
        .ok_or(JSubmitError::Transaction("chain-id"))?;
    let depository_address = row
        .get("contracts")
        .and_then(Value::as_object)
        .and_then(|contracts| contracts.get("depository"))
        .and_then(Value::as_str)
        .and_then(parse_address)
        .ok_or(JSubmitError::Transaction("depository"))?;
    let entity_registry_address = row
        .get("contracts")
        .and_then(Value::as_object)
        .and_then(|contracts| contracts.get("entityRegistry"))
        .and_then(Value::as_str)
        .and_then(parse_address)
        .ok_or(JSubmitError::Transaction("entity-registry"))?;
    let endpoint = row
        .get("rpcs")
        .and_then(Value::as_array)
        .and_then(|rpcs| rpcs.iter().find_map(Value::as_str))
        .ok_or(JSubmitError::Transaction("rpc"))?;
    Ok((
        HttpJsonRpc::for_committed_j(endpoint, row)
            .map_err(|error| JSubmitError::Rpc(error.to_string()))?,
        JSubmitConfig {
            chain_id,
            depository_address,
            operator_private_key,
            max_fee_per_gas: match std::env::var("XLN_EVM_FEE_CEILING_WEI") {
                Ok(value) => U256::from_dec_str(&value)
                    .map_err(|_| JSubmitError::Transaction("evm-fee-ceiling"))?,
                Err(std::env::VarError::NotPresent) => U256::from(200_000_000_000_u64),
                Err(_) => return Err(JSubmitError::Transaction("evm-fee-ceiling")),
            },
            gas_headroom_bps: 12_000,
        },
        entity_registry_address,
    ))
}

fn submit_maintenance(
    replica: &crate::RuntimeReplica,
    operator_private_key: [u8; 32],
    intent: &JMaintenanceIntent,
) -> Result<(), JSubmitError> {
    let (JMaintenanceIntent::MintReserves {
        jurisdiction_name, ..
    }
    | JMaintenanceIntent::ActivateBoard {
        jurisdiction_name, ..
    }) = intent;
    let (rpc, config, entity_registry) =
        live_submit_context(replica, jurisdiction_name, operator_private_key)?;
    let submitter = JSubmitter::new(&rpc, config)?;
    match intent {
        JMaintenanceIntent::MintReserves {
            entity_id,
            token_id,
            amount,
            ..
        } => submitter.submit_mint_reserves(entity_id, *token_id, amount)?,
        JMaintenanceIntent::ActivateBoard {
            target_entity_id, ..
        } => submitter.submit_activate_board(
            entity_registry,
            target_entity_id,
            &operator_private_key,
        )?,
    };
    Ok(())
}

fn recover_pending_j_actions(
    replica: &crate::RuntimeReplica,
) -> Result<Vec<DurableJAttempt>, ResidentRuntimeServiceError> {
    let mut actions = decode_pending_j_submit_attempts(replica.durable.infrastructure())
        .map_err(|error| ResidentRuntimeServiceError::JSubmit(error.to_string()))?
        .into_iter()
        .filter(|attempt| !crate::j_submit::lifecycle::prepared_attempt_completed(replica, attempt))
        .map(DurableJAttempt::from)
        .collect::<Vec<_>>();
    actions.extend(
        crate::j_submit::decode_pending_entity_registry_attempts(replica.durable.infrastructure())
            .map_err(|error| ResidentRuntimeServiceError::JSubmit(error.to_string()))?
            .into_iter()
            .map(DurableJAttempt::EntityRegistry),
    );
    actions.extend(
        crate::j_submit::decode_pending_governance_attempts(replica.durable.infrastructure())
            .map_err(|error| ResidentRuntimeServiceError::JSubmit(error.to_string()))?
            .into_iter()
            .map(DurableJAttempt::Governance),
    );
    Ok(actions)
}

/// Twin of TypeScript `runtimeInputRequiresOutboxCapacity`. Only new local
/// work needs room: whatever another Runtime already sent, and work that
/// consumes, acknowledges or secures existing state, must still pass so a
/// full outbox can drain.
fn requires_outbox_capacity(entity_inputs: &[RuntimeEntityInput]) -> bool {
    entity_inputs.iter().any(|input| {
        let txs = input.canonical()["entityTxs"].as_array();
        input.source_runtime_id().is_none()
            && txs.into_iter().flatten().any(|tx| {
                let kind = tx["type"].as_str().unwrap_or_default();
                !OUTBOX_BACKPRESSURE_EXEMPT_TXS.contains(&kind)
            })
    })
}

/// The committed outbox retains every row, so backpressure applies here, at
/// the admission of new work. The count lives on the committer thread and is
/// read only for inputs that need room.
fn outbox_admission(
    entity_inputs: &[RuntimeEntityInput],
    pending_rows: impl FnOnce() -> usize,
) -> Result<(), String> {
    if !requires_outbox_capacity(entity_inputs) {
        return Ok(());
    }
    let pending = pending_rows();
    if pending < MAX_PENDING_NETWORK_OUTPUTS {
        return Ok(());
    }
    Err(format!(
        "RUNTIME_INPUT_ADMISSION_REJECTED: NETWORK_OUTBOX_BACKPRESSURE pending={pending} \
         max={MAX_PENDING_NETWORK_OUTPUTS}"
    ))
}

fn coalesce_inbound_prefix(
    held: &mut VecDeque<InboundEntityInputs>,
    available: usize,
) -> (Vec<RuntimeEntityInput>, Option<u64>) {
    let mut entity_inputs = Vec::new();
    let mut queued_at: Option<u64> = None;
    while let Some(batch) = held.front() {
        if entity_inputs
            .len()
            .checked_add(batch.entity_inputs.len())
            .is_none_or(|count| count > available)
        {
            break;
        }
        let mut batch = held.pop_front().expect("front above");
        queued_at = match (queued_at, batch.ingress_timestamp) {
            (Some(left), Some(right)) => Some(left.max(right)),
            (left @ Some(_), None) => left,
            (None, right) => right,
        };
        entity_inputs.append(&mut batch.entity_inputs);
    }
    (entity_inputs, queued_at)
}

fn wall_clock_ms() -> Result<u64, ResidentRuntimeServiceError> {
    let value = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ResidentRuntimeServiceError::ClockBeforeEpoch)?
        .as_millis();
    u64::try_from(value)
        .ok()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or(ResidentRuntimeServiceError::ClockUnsafe)
}

fn resolve_live_timestamp(
    previous: u64,
    queued_at: u64,
    now: u64,
) -> Result<u64, ResidentRuntimeServiceError> {
    if [previous, queued_at, now]
        .iter()
        .any(|value| *value > MAX_SAFE_INTEGER)
    {
        return Err(ResidentRuntimeServiceError::ClockUnsafe);
    }
    let future_limit = now
        .checked_add(TIMESTAMP_DRIFT_MS)
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or(ResidentRuntimeServiceError::ClockUnsafe)?;
    if previous > future_limit {
        return Err(ResidentRuntimeServiceError::ClockAhead { previous, now });
    }
    Ok(previous.max(queued_at.min(future_limit)))
}

/// How much more than the pending wire its replacement must offer, as the nodes are configured.
fn replacement_bump_bps() -> Result<u64, JSubmitError> {
    std::env::var("XLN_EVM_REPLACEMENT_BUMP_BPS")
        .ok()
        .map(|value| {
            value
                .parse::<u64>()
                .map_err(|_| JSubmitError::Transaction("replacement-bump"))
        })
        .transpose()
        .map(|value| value.unwrap_or(1250))
}

/// The first deadline still ahead: evidence that is late already must not stop the fee of evidence
/// that still pays. TS `nextResponseDeadline`.
fn next_response_deadline(
    processor: &mut DurableRuntimeProcessor,
    attempt: &DurableJSubmitAttempt,
) -> Result<Option<u64>, ResidentRuntimeServiceError> {
    let response = pending_response_deadline(processor, attempt)?;
    let now = processor.replica()?.state.timestamp;
    let first = evidence_deadlines(processor, attempt)?
        .into_iter()
        .chain(response)
        .filter(|deadline| *deadline > now)
        .min();
    Ok(first.or(response))
}

/// When each payment secret and each Source reveal of the batch stops paying. A secret counts until
/// its lock ends, and a Source reveal until the Source window of its dispute closes. Without a lock
/// or a running dispute there is none. TS `evidenceDeadlines`.
fn evidence_deadlines(
    processor: &mut DurableRuntimeProcessor,
    attempt: &DurableJSubmitAttempt,
) -> Result<Vec<u64>, ResidentRuntimeServiceError> {
    let key = crate::RuntimeEntityKey {
        entity_id: attempt.sealed.entity_id,
        signer_id: format!("0x{}", hex::encode(attempt.sealed.signer_id)),
    };
    let batch = &attempt.sealed.batch;
    let kernel = |error: xln_rscore_entity_kernel::EntityKernelError| {
        ResidentRuntimeServiceError::JSubmit(error.to_string())
    };
    let Some(slot) = processor.replica()?.state.e_replicas.get(&key) else {
        return Ok(Vec::new());
    };
    let locks = xln_rscore_entity_kernel::locks_of_reveals(&slot.entity, batch).map_err(kernel)?;
    let sources = xln_rscore_entity_kernel::source_accounts_of_reveals(&slot.entity, batch)
        .map_err(kernel)?;
    let mut deadlines = if locks.is_empty() {
        Vec::new()
    } else {
        processor.htlc_timelocks(&key, locks)?
    };
    for account in sources {
        let fields = processor.account_envelope_fields(&key, account)?;
        let start = fields.iter().flatten().find_map(|(name, dispute)| {
            dispute
                .u64_field("disputeStartTimestamp")
                .filter(|start| name == "activeDispute" && *start > 0)
        });
        deadlines.extend(start.map(|start| pull_window_end(true, start).saturating_mul(1_000)));
    }
    Ok(deadlines)
}

fn pending_response_deadline(
    processor: &mut DurableRuntimeProcessor,
    attempt: &DurableJSubmitAttempt,
) -> Result<Option<u64>, ResidentRuntimeServiceError> {
    let key = crate::RuntimeEntityKey {
        entity_id: attempt.sealed.entity_id,
        signer_id: format!("0x{}", hex::encode(attempt.sealed.signer_id)),
    };
    let mut earliest = None;
    for op in &attempt.sealed.batch.counter_disputes {
        let Some(fields) =
            processor.account_envelope_fields(&key, AccountId::from_bytes(op.counterentity))?
        else {
            continue;
        };
        let Some((_, active)) = fields.iter().find(|(name, _)| name == "activeDispute") else {
            continue;
        };
        let active = super::output::canonical_json_ref(active)
            .map_err(|e| ResidentRuntimeServiceError::JSubmit(e.to_string()))?;
        if active["observedOnChain"] != true {
            continue;
        }
        if let Some(deadline) = active["disputeTimeout"]
            .as_u64()
            .and_then(|v| v.checked_mul(1000))
        {
            earliest = Some(earliest.map_or(deadline, |old: u64| old.min(deadline)));
        }
    }
    Ok(earliest)
}

fn submit_committed_attempt<'tx>(
    replica: &crate::RuntimeReplica,
    operator_private_key: [u8; 32],
    attempt: &DurableJSubmitAttempt,
    queued: impl IntoIterator<Item = &'tx RuntimeTx>,
    response_deadline: Option<u64>,
    awaited_reveal: Option<String>,
) -> RuntimeTx {
    let base = || JSubmitResultData {
        entity_id: format!("0x{}", hex::encode(attempt.sealed.entity_id)),
        signer_id: format!("0x{}", hex::encode(attempt.sealed.signer_id)),
        jurisdiction_name: attempt.jurisdiction_name.clone(),
        batch_hash: attempt.batch_hash.clone(),
        entity_nonce: attempt.sealed.nonce.low_u64(),
        batch_generation: attempt.batch_generation,
        attempt_id: attempt.attempt_id.clone(),
        attempt_number: attempt.attempt_number,
        attempted_at: attempt.attempted_at,
        outcome: JSubmitResultOutcome::Submitted,
        message: None,
        adapter_failure: None,
        transaction_hash: None,
    };
    let mut replacement_evidence = None;
    let mut prepared_record = None;
    let mut broadcast_hash = None;
    let submit = || -> Result<crate::j_submit::JSubmitPreparation, JSubmitError> {
        // Before every signature and every broadcast, so also for a higher fee, after an expiry and after a restart. A
        // signed batch would keep the reveal itself waiting behind its nonce.
        if let Some(awaited) = awaited_reveal {
            return Err(JSubmitError::Rpc(awaited));
        }
        let (rpc, config, _) =
            live_submit_context(replica, &attempt.jurisdiction_name, operator_private_key)?;
        let chain_id = config.chain_id;
        let submitter = JSubmitter::new(&rpc, config)?;
        if let Some(raw) = &attempt.raw_transaction {
            let mut current_hash = String::new();
            for sibling in attempt
                .competing_transactions
                .iter()
                .chain(std::iter::once(raw))
            {
                let wire = crate::j_submit::prepared_wire::decode_prepared_transaction(
                    sibling,
                    rpc.tron_rpc_attested(),
                )?;
                if sibling == raw {
                    current_hash = format!("0x{}", hex::encode(wire.hash));
                }
                if let Some(receipt) =
                    submitter
                        .receipt_status(&wire.hash, &[])
                        .map_err(|error| match error {
                            JSubmitError::Transaction("receipt-reverted") => JSubmitError::Rpc(
                                "J_PREPARED_RECEIPT_REVERTED_AWAITING_AUTHENTICATED_EVIDENCE"
                                    .into(),
                            ),
                            error => error,
                        })?
                {
                    return Ok(crate::j_submit::JSubmitPreparation::Resolved(receipt));
                }
            }
            let node_rejected = replica
                .entity_slot(
                    &attempt.sealed.entity_id,
                    &format!("0x{}", hex::encode(attempt.sealed.signer_id)),
                )
                .and_then(|(_, local)| local.replica_metadata().get("jSubmitState"))
                .is_some_and(|local| {
                    let message = local
                        .pointer("/lastFailure/message")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    local["txHash"].as_str() == Some(current_hash.as_str())
                        && message.contains("replacement")
                        && (message.contains("underpriced") || message.contains("fee too low"))
                });
            let now = replica.state.timestamp;
            let urgent = response_deadline
                .is_some_and(|deadline| deadline > now && deadline - now <= 120000);
            let manual_bump_bps = attempt
                .fee_overrides
                .as_ref()
                .and_then(|f| f.gas_bump_bps)
                .unwrap_or(0);
            let manual = manual_bump_bps != attempt.requested_gas_bump_bps.unwrap_or(0);
            let age = now.saturating_sub(attempt.fee_bumped_at.unwrap_or(attempt.attempted_at));
            let minimum_bump_bps = replacement_bump_bps()?.max(manual_bump_bps);
            if (manual
                || (node_rejected && response_deadline.is_none_or(|deadline| deadline > now))
                || (age >= if urgent { 30000 } else { 120000 }
                    && response_deadline.is_none_or(|deadline| deadline > now)))
                && !rpc.tron_rpc_attested()
                && let Some(next) = submitter.prepare_evm_replacement(
                    raw,
                    minimum_bump_bps,
                    manual || urgent || node_rejected,
                    attempt
                        .evm_fee_limits
                        .as_ref()
                        .ok_or(JSubmitError::Transaction("evm-fee-limits-missing"))?,
                )?
            {
                replacement_evidence =
                    Some(serde_json::json!({"kind":"evm-fee","minimumBumpBps":minimum_bump_bps}));
                return Ok(crate::j_submit::JSubmitPreparation::Prepared(next));
            }
            if let Some((next, evidence)) = submitter.prepare_native_replacement(raw)? {
                replacement_evidence = Some(evidence);
                return Ok(crate::j_submit::JSubmitPreparation::Prepared(next));
            }
            // A node rejection belongs to this exact signed sibling. Keeping an
            // older hash would hide "replacement underpriced" on the next retry.
            broadcast_hash = Some(current_hash);
            return submitter
                .broadcast_prepared(raw, &[])
                .map(crate::j_submit::JSubmitPreparation::Resolved);
        }
        let (entity_state, entity_replica) = replica
            .entity_slot(
                &attempt.sealed.entity_id,
                &format!("0x{}", hex::encode(attempt.sealed.signer_id)),
            )
            .ok_or(JSubmitError::Transaction("local-entity-slot"))?;
        if let Some(local) = entity_replica.replica_metadata().get("jSubmitState")
            && local.get("batchHash").and_then(Value::as_str) == Some(attempt.batch_hash.as_str())
            && local.get("entityNonce").and_then(Value::as_u64)
                == Some(attempt.sealed.nonce.low_u64())
            && local.get("batchGeneration").and_then(Value::as_u64)
                == Some(attempt.batch_generation)
            && let Some(hash) = local.get("txHash").and_then(Value::as_str)
        {
            let transaction_hash: [u8; 32] = hash
                .strip_prefix("0x")
                .and_then(|value| hex::decode(value).ok())
                .and_then(|bytes| bytes.try_into().ok())
                .ok_or(JSubmitError::Transaction("known-transaction-hash"))?;
            // Recovered pending I/O polls the same transaction; no second sender nonce.
            return Ok(crate::j_submit::JSubmitPreparation::Resolved(
                submitter.receipt_status(&transaction_hash, &[])?.unwrap_or(
                    JSubmitOutcome::Broadcast {
                        transaction_hash,
                        transaction_nonce: 0,
                    },
                ),
            ));
        }
        let current_board = entity_state
            .certified_board_authority()
            .current_board_hash(&attempt.sealed.entity_id);
        let authority = |entity_id: &[u8; 32], board_hash: &[u8; 32], _claim_index: usize| {
            entity_id == &attempt.sealed.entity_id && current_board.as_ref() == Some(board_hash)
        };
        let signed = signed_nonces(replica, queued, chain_id, &operator_private_key)?;
        let superseded = superseded_batch_wires(replica, attempt)
            .map_err(|_| JSubmitError::Transaction("pending-outbox"))?;
        let approved =
            crate::j_submit::approved_fee(&attempt.sealed.batch, attempt.fee_overrides.as_ref())?;
        let payer_nonce = submitter
            .find_stuck_wire(&superseded, replacement_bump_bps()?.max(1250), approved)?
            .unwrap_or_else(|| {
                PayerNonce::From(signed.last().map_or(0, |nonce| nonce.saturating_add(1)))
            });
        let prepared = submitter.prepare_batch(
            &attempt.sealed,
            attempt.fee_overrides.as_ref(),
            Some(&operator_private_key),
            Some(&authority),
            &[],
            payer_nonce,
        )?;
        if let crate::j_submit::JSubmitPreparation::Prepared(raw) = &prepared {
            prepared_record = Some(submitter.prepared_record(
                &attempt.jurisdiction_name,
                &attempt.attempt_id,
                raw.clone(),
                approved,
            )?);
        }
        Ok(prepared)
    };
    let outcome = match submit() {
        Ok(crate::j_submit::JSubmitPreparation::Prepared(raw_transaction)) => {
            if let Some(evidence) = replacement_evidence {
                let value = serde_json::json!({"jurisdictionName":attempt.jurisdiction_name,"attemptId":attempt.attempt_id,
                    "previousTransactionHash": if evidence["kind"] == "evm-fee" {
                        let raw = attempt.raw_transaction.as_ref().expect("replacement source");
                        format!("0x{}", hex::encode(crate::j_submit::prepared_wire::decode_prepared_transaction(raw, false).expect("validated wire").hash))
                    } else { evidence["oldTransactionHash"].as_str().expect("native source hash").to_owned() },"rawTransaction":raw_transaction,"evidence":evidence});
                return RuntimeTx::ReplaceJPreparedTransaction(
                    crate::j_submit::decode_replacement(&value)
                        .expect("validated native replacement callback"),
                );
            }
            return RuntimeTx::RecordJPreparedTransaction(
                prepared_record.expect("initial prepared authorization"),
            );
        }
        Ok(crate::j_submit::JSubmitPreparation::Resolved(outcome)) => Ok(outcome),
        Err(error) => Err(error),
    };
    let result = match outcome {
        Ok(JSubmitOutcome::MinedAwaitingAuthentication {
            transaction_hash, ..
        }) => {
            let mut result = base();
            result.transaction_hash = Some(format!("0x{}", hex::encode(transaction_hash)));
            result
        }
        Ok(JSubmitOutcome::Broadcast {
            transaction_hash, ..
        }) => {
            let mut result = base();
            let message = "J_SUBMIT_TRANSACTION_NOT_MINED".to_string();
            result.outcome = JSubmitResultOutcome::TransientFailure;
            result.message = Some(message.clone());
            result.transaction_hash = Some(format!("0x{}", hex::encode(transaction_hash)));
            result.adapter_failure = Some(JAdapterFailure {
                category: "transient".into(),
                code: "J_SUBMIT_TRANSACTION_NOT_MINED".into(),
                message,
            });
            result
        }
        Ok(JSubmitOutcome::Authenticated(evidence)) => {
            let mut result = base();
            result.outcome = JSubmitResultOutcome::Reconciled;
            result.transaction_hash = Some(format!("0x{}", hex::encode(evidence.transaction_hash)));
            result
        }
        Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence) => {
            let mut result = base();
            result.outcome = JSubmitResultOutcome::EventBarrier;
            result.message = Some("authenticated-j-events-before-submit".into());
            result
        }
        Err(error) => {
            let mut result = base();
            result.transaction_hash = broadcast_hash;
            let transient = error.is_transient();
            let message = truncate_failure(error.to_string());
            result.outcome = if transient {
                JSubmitResultOutcome::TransientFailure
            } else {
                JSubmitResultOutcome::TerminalFailure
            };
            result.message = Some(message.clone());
            result.adapter_failure = Some(JAdapterFailure {
                category: if transient { "transient" } else { "terminal" }.into(),
                code: if transient {
                    "J_SUBMIT_TRANSIENT"
                } else {
                    "J_SUBMIT_FATAL"
                }
                .into(),
                message,
            });
            result
        }
    };
    RuntimeTx::RecordJSubmitResult(result)
}

fn submit_committed_provider_attempt(
    replica: &crate::RuntimeReplica,
    operator_private_key: [u8; 32],
    attempt: &DurableEntityRegistryActionAttempt,
) -> EntityRegistryActionResultData {
    let entity_id = attempt.intent.entity_id.clone();
    let signer_id = format!("0x{}", hex::encode(attempt.signer_id));
    let action_hash = format!("0x{}", hex::encode(attempt.intent.action_hash));
    let base = || EntityRegistryActionResultData {
        entity_id: entity_id.clone(),
        signer_id: signer_id.clone(),
        jurisdiction_name: attempt.jurisdiction_name.clone(),
        action_hash: action_hash.clone(),
        action_nonce: attempt.intent.action_nonce,
        generation: attempt.intent.generation,
        attempt_id: attempt.attempt_id.clone(),
        attempt_number: attempt.attempt_number,
        attempted_at: attempt.attempted_at,
        outcome: EntityRegistryActionResultOutcome::Submitted,
        message: None,
        adapter_failure: None,
        transaction_hash: None,
    };
    let submit = || -> Result<JSubmitOutcome, JSubmitError> {
        let entity_word =
            parse_word(&entity_id).ok_or(JSubmitError::Transaction("provider-entity-id"))?;
        let (entity_state, _) = replica
            .entity_slot(&entity_word, &signer_id)
            .ok_or(JSubmitError::Transaction("provider-local-entity-slot"))?;
        let still_pending = replica
            .entity_slot(&entity_word, &signer_id)
            .map(|(state, _)| state)
            .and_then(|state| state.entity.entity_registry_action_state.as_ref())
            .and_then(|state| state.pending.as_ref())
            .is_some_and(|intent| intent == &attempt.intent);
        if !still_pending {
            return Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence);
        }
        let operator = xln_rscore_crypto::address_of_private_key(&operator_private_key)
            .ok_or(JSubmitError::Transaction("operator-key"))?;
        if operator != attempt.signer_id {
            return Err(JSubmitError::Transaction("provider-signer-mismatch"));
        }
        let (rpc, config, _) =
            live_submit_context(replica, &attempt.jurisdiction_name, operator_private_key)?;
        let submitter = JSubmitter::new(&rpc, config)?;
        let current_board = entity_state
            .certified_board_authority()
            .current_board_hash(&entity_word);
        let authority = |claimed_entity: &[u8; 32], board_hash: &[u8; 32], _claim_index: usize| {
            claimed_entity == &entity_word && current_board.as_ref() == Some(board_hash)
        };
        submitter.submit_entity_registry_action(
            &attempt.intent,
            &attempt.hanko,
            &operator_private_key,
            Some(&authority),
        )
    };
    match submit() {
        Ok(JSubmitOutcome::MinedAwaitingAuthentication {
            transaction_hash, ..
        }) => {
            let mut result = base();
            result.transaction_hash = Some(format!("0x{}", hex::encode(transaction_hash)));
            result
        }
        Ok(JSubmitOutcome::Broadcast {
            transaction_hash, ..
        }) => {
            let mut result = base();
            let message = "ENTITY_REGISTRY_ACTION_TRANSACTION_NOT_MINED".to_string();
            result.outcome = EntityRegistryActionResultOutcome::TransientFailure;
            result.message = Some(message.clone());
            result.transaction_hash = Some(format!("0x{}", hex::encode(transaction_hash)));
            result.adapter_failure = Some(JAdapterFailure {
                category: "transient".into(),
                code: "ENTITY_REGISTRY_ACTION_TRANSACTION_NOT_MINED".into(),
                message,
            });
            result
        }
        Ok(JSubmitOutcome::Authenticated(evidence)) => {
            let mut result = base();
            result.outcome = EntityRegistryActionResultOutcome::Reconciled;
            result.transaction_hash = Some(format!("0x{}", hex::encode(evidence.transaction_hash)));
            result
        }
        Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence) => {
            let mut result = base();
            let stale = parse_word(&entity_id)
                .and_then(|entity_word| replica.entity_slot(&entity_word, &signer_id))
                .map(|(state, _)| state)
                .and_then(|state| state.entity.entity_registry_action_state.as_ref())
                .and_then(|state| state.pending.as_ref())
                .is_none();
            result.outcome = if stale {
                EntityRegistryActionResultOutcome::Reconciled
            } else {
                EntityRegistryActionResultOutcome::TransientFailure
            };
            result.message = Some(
                if stale {
                    "entity-registry-action-finalized-before-submit"
                } else {
                    "entity-registry-action-awaiting-authenticated-event"
                }
                .into(),
            );
            result
        }
        Err(reason) => {
            let mut result = base();
            let transient = reason.is_transient();
            let message = truncate_failure(reason.to_string());
            result.outcome = if transient {
                EntityRegistryActionResultOutcome::TransientFailure
            } else {
                EntityRegistryActionResultOutcome::TerminalFailure
            };
            result.message = Some(message.clone());
            result.adapter_failure = Some(JAdapterFailure {
                category: if transient { "transient" } else { "terminal" }.into(),
                code: if transient {
                    "J_SUBMIT_TRANSIENT"
                } else {
                    "J_SUBMIT_FATAL"
                }
                .into(),
                message,
            });
            result
        }
    }
}

fn submit_committed_governance_attempt(
    replica: &crate::RuntimeReplica,
    operator_private_key: [u8; 32],
    attempt: &DurableGovernanceAttempt,
) -> GovernanceResultData {
    let entity_id = format!("0x{}", hex::encode(attempt.shareholder_entity_id));
    let signer_id = format!("0x{}", hex::encode(attempt.signer_id));
    let proposal_hash = format!("0x{}", hex::encode(attempt.proposal_hash));
    let payload_hash = format!("0x{}", hex::encode(attempt.payload_hash));
    let base = || GovernanceResultData {
        jurisdiction_name: attempt.jurisdiction_name.clone(),
        entity_id: entity_id.clone(),
        signer_id: signer_id.clone(),
        proposal_hash: proposal_hash.clone(),
        payload_hash: payload_hash.clone(),
        attempt_id: attempt.attempt_id.clone(),
        attempt_number: attempt.attempt_number,
        attempted_at: attempt.attempted_at,
        outcome: GovernanceResultOutcome::Submitted,
        message: None,
        adapter_failure: None,
        transaction_hash: None,
    };
    let submit = || -> Result<JSubmitOutcome, JSubmitError> {
        let operator = xln_rscore_crypto::address_of_private_key(&operator_private_key)
            .ok_or(JSubmitError::Transaction("operator-key"))?;
        if operator != attempt.signer_id {
            return Err(JSubmitError::Transaction("governance-signer-mismatch"));
        }
        let pending =
            crate::j_submit::decode_pending_governance_attempts(replica.durable.infrastructure())
                .map_err(|_| JSubmitError::Transaction("governance-pending-invalid"))?;
        let pending_count = pending
            .iter()
            .filter(|row| row.attempt_id == attempt.attempt_id)
            .count();
        if pending_count == 0 {
            return Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence);
        }
        if pending_count != 1 {
            return Err(JSubmitError::Transaction("governance-pending-duplicated"));
        }
        let (entity_state, _) = replica
            .entity_slot(&attempt.shareholder_entity_id, &signer_id)
            .ok_or(JSubmitError::Transaction("governance-local-entity-slot"))?;
        let (rpc, config, entity_registry) =
            live_submit_context(replica, &attempt.jurisdiction_name, operator_private_key)?;
        let submitter = JSubmitter::new(&rpc, config)?;
        let supporter_hankos = attempt
            .supporter_votes
            .iter()
            .map(|vote| (&vote.entity_id, vote.hanko.as_slice()))
            .collect::<Vec<_>>();
        let authority = |claimed_entity: &[u8; 32], board_hash: &[u8; 32], _claim_index: usize| {
            entity_state
                .certified_board_authority()
                .current_board_hash(claimed_entity)
                .as_ref()
                == Some(board_hash)
        };
        submitter.submit_control_board_proposal(crate::j_submit::ControlBoardProposal {
            entity_registry,
            shareholder_entity_id: &attempt.shareholder_entity_id,
            target_entity_id: &attempt.target_entity_id,
            authority: attempt.authority,
            encoded_board: &attempt.encoded_board,
            target_board_epoch: attempt.target_board_epoch,
            action_nonce: attempt.action_nonce,
            proposal_hash: &attempt.proposal_hash,
            supporter_hankos: &supporter_hankos,
            signer_key: &operator_private_key,
            board_authority: Some(&authority),
        })
    };
    match submit() {
        Ok(JSubmitOutcome::MinedAwaitingAuthentication {
            transaction_hash, ..
        }) => {
            let mut result = base();
            result.transaction_hash = Some(format!("0x{}", hex::encode(transaction_hash)));
            result
        }
        Ok(JSubmitOutcome::Broadcast {
            transaction_hash, ..
        }) => {
            let mut result = base();
            let message = "GOVERNANCE_TRANSACTION_NOT_MINED".to_string();
            result.outcome = GovernanceResultOutcome::TransientFailure;
            result.message = Some(message.clone());
            result.transaction_hash = Some(format!("0x{}", hex::encode(transaction_hash)));
            result.adapter_failure = Some(JAdapterFailure {
                category: "transient".into(),
                code: "GOVERNANCE_TRANSACTION_NOT_MINED".into(),
                message,
            });
            result
        }
        Ok(JSubmitOutcome::Authenticated(evidence)) => {
            let mut result = base();
            result.outcome = GovernanceResultOutcome::Reconciled;
            result.transaction_hash = Some(format!("0x{}", hex::encode(evidence.transaction_hash)));
            result
        }
        Ok(JSubmitOutcome::AwaitingAuthenticatedEvidence) => {
            let mut result = base();
            result.outcome = GovernanceResultOutcome::Reconciled;
            result.message = Some("governance-finalized-before-submit".into());
            result
        }
        Err(reason) => {
            let mut result = base();
            let transient = reason.is_transient();
            let message = truncate_failure(reason.to_string());
            result.outcome = if transient {
                GovernanceResultOutcome::TransientFailure
            } else {
                GovernanceResultOutcome::TerminalFailure
            };
            result.message = Some(message.clone());
            result.adapter_failure = Some(JAdapterFailure {
                category: if transient { "transient" } else { "terminal" }.into(),
                code: if transient {
                    "J_SUBMIT_TRANSIENT"
                } else {
                    "J_SUBMIT_FATAL"
                }
                .into(),
                message,
            });
            result
        }
    }
}

fn canonical_field<'a>(
    value: &'a xln_rscore_protocol::CanonicalValue,
    name: &str,
) -> Option<&'a xln_rscore_protocol::CanonicalValue> {
    match value {
        xln_rscore_protocol::CanonicalValue::Object(fields) => fields
            .iter()
            .find_map(|(key, value)| (key == name).then_some(value)),
        _ => None,
    }
}

fn canonical_text(value: Option<&xln_rscore_protocol::CanonicalValue>) -> Option<String> {
    match value? {
        xln_rscore_protocol::CanonicalValue::String(value) => {
            Some(value.trim().to_ascii_lowercase())
        }
        _ => None,
    }
}
fn canonical_u64(value: Option<&xln_rscore_protocol::CanonicalValue>) -> Option<u64> {
    match value? {
        xln_rscore_protocol::CanonicalValue::Number(value) => value.as_str().parse().ok(),
        xln_rscore_protocol::CanonicalValue::BigInt(value) => u64::try_from(value.clone()).ok(),
        _ => None,
    }
}

fn parse_address(value: &str) -> Option<[u8; 20]> {
    let body = value.strip_prefix("0x")?;
    if body.len() != 40 {
        return None;
    }
    hex::decode(body).ok()?.try_into().ok()
}

fn parse_word(value: &str) -> Option<[u8; 32]> {
    let raw = value.strip_prefix("0x")?;
    let bytes = hex::decode(raw).ok()?;
    bytes.try_into().ok()
}

fn truncate_failure(value: String) -> String {
    let length = value.encode_utf16().count();
    if length <= 4_096 {
        return value;
    }
    let suffix = format!("...[truncated:{length}]");
    let keep = 4_096_usize.saturating_sub(suffix.encode_utf16().count());
    let mut used = 0_usize;
    let mut end = 0_usize;
    for (idx, ch) in value.char_indices() {
        let width = ch.len_utf16();
        if used + width > keep {
            break;
        }
        used += width;
        end = idx + ch.len_utf8();
    }
    format!("{}{suffix}", &value[..end])
}

#[derive(Debug, Error)]
pub enum ResidentRuntimeServiceError {
    #[error("RRS_LIVE_RUNTIME_ID:durable={durable}:ingress={ingress}")]
    RuntimeId { durable: String, ingress: String },
    #[error("RRS_LIVE_CLOCK_BEFORE_EPOCH")]
    ClockBeforeEpoch,
    #[error("RRS_LIVE_CLOCK_UNSAFE")]
    ClockUnsafe,
    #[error("RRS_LIVE_J_SUBMIT:{0}")]
    JSubmit(String),
    #[error("RRS_LIVE_J_WATCHER:{0}")]
    JWatcher(String),
    #[error("RRS_LIVE_CLOCK_AHEAD:previous={previous}:now={now}")]
    ClockAhead { previous: u64, now: u64 },
    #[error("RRS_LIVE_RUNTIME_CONFIG:{0}")]
    RuntimeConfig(&'static str),
    #[error("{0}")]
    Processor(Box<DurableRuntimeProcessorError>),
    #[error(transparent)]
    Transport(#[from] RuntimeTransportError),
    #[error(transparent)]
    InboundRoute(#[from] super::EntityRouteError),
}

impl From<DurableRuntimeProcessorError> for ResidentRuntimeServiceError {
    fn from(error: DurableRuntimeProcessorError) -> Self {
        Self::Processor(Box::new(error))
    }
}

#[cfg(test)]
#[path = "tests/j_submit/replacement.rs"]
mod replacement_tests;

#[cfg(test)]
#[path = "tests/reveals/carrier.rs"]
mod reveal_carrier_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn live_preparation_authorizes_the_configured_ceiling_with_the_wire_payer() {
        let mut replica = crate::machine::tests::replica(crate::RuntimeLimits::default()).unwrap();
        let key = [0x21; 32];
        *replica.durable.j_replicas_mut() = json!([["SimNet", {"chainId":31337,
            "contracts":{"depository":format!("0x{}", "22".repeat(20)), "entityRegistry":format!("0x{}", "23".repeat(20))},
            "rpcs":["http://127.0.0.1:1"]}]]);
        let (rpc, config, _) = live_submit_context(&replica, "SimNet", key).unwrap();
        let ceiling = config.max_fee_per_gas;
        let raw = format!(
            "0x{}",
            hex::encode(
                crate::j_submit::Eip1559Transaction {
                    chain_id: 31337,
                    nonce: 7,
                    to: [0x22; 20],
                    value: 0.into(),
                    data: vec![1],
                    gas_limit: 50000.into(),
                    max_fee_per_gas: 2.into(),
                    max_priority_fee_per_gas: 1.into(),
                }
                .sign(&key)
                .unwrap()
                .raw
            )
        );
        let record = JSubmitter::new(&rpc, config)
            .unwrap()
            .prepared_record("SimNet", "initial-attempt", raw.clone(), None)
            .unwrap();
        let limits = record
            .fee_authorization
            .unwrap()
            .validate("SimNet", "initial-attempt", &raw)
            .unwrap();
        assert_eq!(limits.max_fee_per_gas, ceiling);
        assert_eq!(limits.max_priority_fee_per_gas, ceiling);
        assert!(limits.max_fee_per_gas > 2.into());
    }

    #[test]
    fn rejected_runtime_output_does_not_stop_live_ingress_or_admit_batch_prefix() {
        use crate::processor::{
            EntityRoute, EntityRouteTable, RuntimeDurableEnvelope, RuntimeSignerLabel,
        };
        use crate::storage::native::{NativeRuntimeStore, NativeStorageConfig};
        use crate::transport::{DirectRuntimeIngressConfig, derive_local_runtime_id};
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        let seed = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
        let label = "runtime";
        let runtime_id = derive_local_runtime_id(seed, label).expect("local Runtime");
        let peer = format!("0x{}", "22".repeat(20));
        let source = format!("0x{}", "33".repeat(32));
        let source_signer = format!("0x{}", "44".repeat(20));
        let mut replica = crate::machine::tests::replica(crate::RuntimeLimits::hlt())
            .expect("real resident Account and Entity");
        // This ingress test owns no J domain (its Entity jurisdiction is None).
        // Build the supported no-J runtime, rather than unrelated RPC-less J replicas.
        replica.durable = RuntimeDurableEnvelope::decode(
            &json!({
                "runtimeId":runtime_id,"runtimeConfig":{"minFrameDelayMs":5},
                "infrastructure":{},"jReplicas":[]
            }),
            [0; 32],
        )
        .expect("canonical no-J ingress runtime");
        let target = replica
            .state
            .e_replicas
            .keys()
            .next()
            .expect("target")
            .clone();
        let initial_root = replica.state.e_replicas[&target].accounts_root;
        let initial_height = replica.state.height;
        let directory = std::env::temp_dir().join(format!(
            "xln-source-ingress-rejection-{}-{}",
            std::process::id(),
            wall_clock_ms().expect("clock")
        ));
        let store = NativeRuntimeStore::open(&directory, NativeStorageConfig::default())
            .expect("real native WAL");
        let routes = EntityRouteTable::new([
            EntityRoute {
                target_entity_id: source.clone(),
                target_runtime_id: peer.clone(),
                target_signer_id: source_signer.clone(),
                websocket_url: None,
            },
            EntityRoute {
                target_entity_id: format!("0x{}", "ff".repeat(32)),
                target_runtime_id: peer.clone(),
                target_signer_id: source_signer.clone(),
                websocket_url: None,
            },
        ])
        .expect("pinned source and honest Account peer");
        let processor = DurableRuntimeProcessor::new(
            replica,
            store,
            routes,
            seed,
            RuntimeSignerLabel::new(label).expect("Runtime signer"),
        )
        .expect("real durable processor");
        let ingress = DirectRuntimeIngress::bind(DirectRuntimeIngressConfig::production(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            seed,
            label,
        ))
        .expect("real ingress");
        let mut service = ResidentRuntimeService::new(
            processor,
            ingress,
            Box::new(crate::CanonicalEntityInfraMaterializer::new()),
        )
        .expect("live service");
        let wire = json!({
            "entityId": format!("0x{}", hex::encode(target.entity_id)),
            "signerId": target.signer_id, "runtimeId": runtime_id, "from": peer,
            "sourceRuntimeFrame": {"height": 1, "timestamp": 100},
            "entityTxs": [{"type": "runtimeOutput", "data": {
                "protocol": "cross-j", "sourceEntityId": source, "sourceSignerId": source_signer,
                "targetEntityId": format!("0x{}", hex::encode(target.entity_id)),
                "entityTxs": [{"type": "prepareDispute", "data": {
                    "counterpartyEntityId": format!("0x{}", "ff".repeat(32)),
                    "crossJurisdictionRouteId": "ingress-rejection"
                }}]
            }}]
        });
        let valid = RuntimeEntityInput::decode(wire.clone()).expect("valid wrapper");
        let mut forged_wire = wire;
        forged_wire["entityTxs"][0]["data"]["sourceSignerId"] =
            json!(format!("0x{}", "55".repeat(20)));
        let forged = RuntimeEntityInput::decode(forged_wire).expect("well-formed forgery");
        let batch = |inputs: Vec<RuntimeEntityInput>| InboundEntityInputs {
            peer_runtime_id: peer.clone(),
            message_id: "source-binding".into(),
            source_runtime_height: 1,
            source_runtime_timestamp: 100,
            ingress_timestamp: Some(100),
            entity_tx_count: inputs.len() as u64,
            entity_inputs: inputs,
        };
        // Equal sender and source frame are not a physical envelope id.
        // A bad command rejects its own batch, never a second message.
        let mut bad = crate::machine::signed_commands()("22", &[3])
            .canonical()
            .clone();
        bad["runtimeId"] = json!(runtime_id);
        bad["sourceRuntimeFrame"] = valid.canonical()["sourceRuntimeFrame"].clone();
        let invalid = RuntimeEntityInput::decode(bad).expect("signed nonce gap");
        let mut mixed = batch(vec![valid.clone(), invalid]);
        mixed.message_id = "invalid-command".into();
        assert!(
            service
                .accept_inbound_event(InboundRuntimeEvent::EntityInputs(mixed))
                .expect("reject the physical envelope without stopping ingress")
                .is_none()
        );
        let mut separate = batch(vec![valid.clone()]);
        separate.message_id = "valid-output".into();
        let admitted = service
            .accept_inbound_event(InboundRuntimeEvent::EntityInputs(separate))
            .expect("independent ingress")
            .expect("distinct transport message");
        assert_eq!(admitted.entity_inputs.len(), 1);
        assert_eq!(admitted.entity_inputs[0].canonical(), valid.canonical());
        assert!(
            service
                .accept_inbound_event(InboundRuntimeEvent::EntityInputs(batch(vec![
                    valid.clone(),
                    forged.clone()
                ])))
                .expect("hostile ingress is nonfatal")
                .is_none()
        );
        assert!(
            service.held_inbound.is_empty(),
            "no valid prefix was admitted"
        );
        let unchanged = service
            .processor
            .replica()
            .expect("processor stays healthy");
        assert_eq!(unchanged.state.height, initial_height);
        assert_eq!(
            unchanged.state.e_replicas[&target].accounts_root,
            initial_root
        );
        assert_eq!(unchanged.mempool.entity_input_count(), 0);
        assert!(matches!(
            service.process_batch_at(Some(batch(vec![forged])), 100),
            Err(ResidentRuntimeServiceError::InboundRoute(_)),
        ));
        // A peer can address an unknown Entity or the wrong validator. Neither
        // row may reach the durable reducer and poison its resident state.
        for (entity_id, signer_id) in [
            (format!("0x{}", "ee".repeat(32)), target.signer_id.clone()),
            (
                format!("0x{}", hex::encode(target.entity_id)),
                "unknown-validator".into(),
            ),
        ] {
            let unknown = RuntimeEntityInput::decode(json!({
                "entityId":entity_id,"signerId":signer_id,
                "runtimeId":runtime_id,"from":peer,
                "sourceRuntimeFrame":{"height":1,"timestamp":100},"entityTxs":[]
            }))
            .expect("well-formed hostile destination");
            assert!(
                matches!(
                    service.process_batch_at(Some(batch(vec![unknown])), 100),
                    Err(ResidentRuntimeServiceError::InboundRoute(_))
                ),
                "unknown remote destination must be rejected before durable processing"
            );
            assert_eq!(
                service
                    .processor
                    .replica()
                    .expect("not poisoned")
                    .state
                    .height,
                initial_height
            );
        }
        let admitted = service
            .accept_inbound_event(InboundRuntimeEvent::EntityInputs(batch(vec![valid])))
            .expect("following authenticated source remains accepted")
            .expect("semantic validation belongs to the reducer");
        service
            .process_batch_at(Some(admitted), 100)
            .expect("missing cross route must reject without halting live Runtime");
        let rejected = service
            .processor
            .replica()
            .expect("typed reject preserves Runtime");
        assert_eq!(
            rejected.state.e_replicas[&target].accounts_root,
            initial_root
        );
        assert_eq!(rejected.mempool.entity_input_count(), 0);
        let after_reject_height = rejected.state.height;
        let honest = RuntimeEntityInput::decode(json!({
            "entityId": format!("0x{}", hex::encode(target.entity_id)),
            "signerId": target.signer_id,
            "entityTxs": [{"type":"extendCredit", "data":{
                "counterpartyEntityId":format!("0x{}", "ff".repeat(32)),
                "tokenId":1, "amount":{"__xlnType":"BigInt", "value":"7"}
            }}]
        }))
        .expect("honest financial input");
        service
            .process_local_entity_inputs_at(vec![honest], 101)
            .expect("honest successor commits")
            .expect("honest successor makes progress");
        assert!(
            service
                .processor
                .replica()
                .expect("healthy successor")
                .state
                .height
                > after_reject_height
        );
        let before_tail = service.processor.replica().unwrap().state.height;
        let mixed = [
            json!({"type":"requestCrossJurisdictionClear", "data":{"orderId":"missing-planning-route"}}),
            json!({"type":"extendCredit", "data":{
                "counterpartyEntityId":format!("0x{}", "ff".repeat(32)),
                "tokenId":1, "amount":{"__xlnType":"BigInt", "value":"8"}
            }})
        ].into_iter().map(|tx| RuntimeEntityInput::decode(json!({
            "entityId": format!("0x{}", hex::encode(target.entity_id)),
            "signerId": target.signer_id, "entityTxs":[tx]
        })).expect("same-signer command")).collect();
        let tail_report = service
            .process_local_entity_inputs_at(mixed, 102)
            .expect("planning reject evicts one command, not the signer lane")
            .expect("honest tail is certified");
        assert_eq!(tail_report.entity_txs_selected, 1);
        // A service turn may admit only one queued Runtime envelope. Process
        // the remaining real work before asserting the queue is drained.
        for now in 103..107 {
            if service
                .processor
                .replica()
                .unwrap()
                .mempool
                .entity_input_count()
                == 0
            {
                break;
            }
            service
                .process_batch_at(None, now)
                .expect("queued honest successor progresses");
        }
        let after_tail = service.processor.replica().expect("healthy mixed queue");
        assert!(after_tail.state.height > before_tail);
        assert_eq!(after_tail.mempool.entity_input_count(), 0);
        assert!(after_tail.e_replicas[&target].entity_mempool.is_empty());
        service.shutdown().expect("shutdown real ingress");
        drop(service);
        std::fs::remove_dir_all(directory).expect("remove fixture WAL");
    }

    fn entity_input() -> RuntimeEntityInput {
        RuntimeEntityInput::decode(json!({
            "entityId": format!("0x{}", "11".repeat(32)),
            "signerId": format!("0x{}", "22".repeat(20)),
            "entityTxs": [],
        }))
        .expect("entity input")
    }

    fn inbound(count: usize, timestamp: Option<u64>) -> InboundEntityInputs {
        InboundEntityInputs {
            peer_runtime_id: "peer".into(),
            message_id: "message".into(),
            source_runtime_height: 1,
            source_runtime_timestamp: 1,
            ingress_timestamp: timestamp,
            entity_tx_count: 0,
            entity_inputs: (0..count).map(|_| entity_input()).collect(),
        }
    }

    #[test]
    fn ready_socket_batches_coalesce_as_one_whole_message_fifo_prefix() {
        let mut held = VecDeque::from([
            inbound(2, Some(100)),
            inbound(3, Some(120)),
            inbound(6, Some(110)),
        ]);
        let (inputs, queued_at) = coalesce_inbound_prefix(&mut held, 5);
        assert_eq!(inputs.len(), 5);
        assert_eq!(queued_at, Some(120));
        assert_eq!(held.len(), 1);
        assert_eq!(held.front().map(|batch| batch.entity_inputs.len()), Some(6));
    }

    #[test]
    fn full_outbox_refuses_new_local_work_and_admits_what_drains_it() {
        let entity_id = format!("0x{}", "11".repeat(32));
        let signer_id = format!("0x{}", "22".repeat(20));
        let local = |entity_txs: Value| {
            RuntimeEntityInput::decode(json!({
                "entityId": entity_id,
                "signerId": signer_id,
                "entityTxs": entity_txs,
            }))
            .expect("local entity input")
        };
        let new_work = local(json!([{
            "type": "chat",
            "data": {"from": signer_id, "message": "new work"},
        }]));
        let trigger_only = entity_input();
        let security_job = local(json!([{
            "type": "prepareDispute",
            "data": {"counterpartyEntityId": format!("0x{}", "ff".repeat(32))},
        }]));
        // The wrapper is not exempt by type: only its transport origin admits it.
        let delivered = RuntimeEntityInput::decode(json!({
            "entityId": entity_id, "signerId": signer_id,
            "runtimeId": format!("0x{}", "66".repeat(20)),
            "from": format!("0x{}", "77".repeat(20)),
            "sourceRuntimeFrame": {"height": 1, "timestamp": 100},
            "entityTxs": [{"type": "runtimeOutput", "data": {
                "protocol": "cross-j", "sourceEntityId": format!("0x{}", "33".repeat(32)),
                "sourceSignerId": format!("0x{}", "44".repeat(20)), "targetEntityId": entity_id,
                "entityTxs": [{"type": "crossJurisdictionFillNotice", "data": {
                    "orderId": "ingress-rejection", "fillSeq": 1,
                    "cumulativeExecutionSourceAmount": {"__xlnType": "BigInt", "value": "1"},
                    "cumulativeExecutionTargetAmount": {"__xlnType": "BigInt", "value": "1"}
                }}]
            }}]
        }))
        .expect("Runtime output delivered by another Runtime");
        let admit = |input: &RuntimeEntityInput, pending: usize| {
            outbox_admission(std::slice::from_ref(input), || pending)
        };

        assert_eq!(admit(&new_work, MAX_PENDING_NETWORK_OUTPUTS - 1), Ok(()));
        assert_eq!(
            admit(&new_work, MAX_PENDING_NETWORK_OUTPUTS).unwrap_err(),
            "RUNTIME_INPUT_ADMISSION_REJECTED: NETWORK_OUTBOX_BACKPRESSURE pending=10000 max=10000",
        );
        for draining in [&trigger_only, &security_job, &delivered] {
            assert_eq!(admit(draining, usize::MAX), Ok(()));
        }
    }

    #[test]
    fn live_frame_delay_is_one_start_to_start_remainder() {
        let started = Instant::now();
        assert_eq!(
            remaining_frame_delay(
                Duration::from_millis(100),
                Some(started),
                started + Duration::from_millis(75),
            ),
            Duration::from_millis(25),
        );
        assert_eq!(
            remaining_frame_delay(
                Duration::from_millis(100),
                Some(started),
                started + Duration::from_millis(125),
            ),
            Duration::ZERO,
        );
        assert_eq!(
            remaining_frame_delay(Duration::ZERO, Some(started), started),
            Duration::ZERO,
        );
        assert_eq!(
            remaining_frame_delay(Duration::from_millis(100), None, started),
            Duration::ZERO,
        );
    }

    #[test]
    fn timestamp_matches_typescript_clamp() {
        assert_eq!(resolve_live_timestamp(100, 150, 200).expect("clock"), 150);
        assert_eq!(resolve_live_timestamp(175, 150, 200).expect("clock"), 175);
        assert_eq!(
            resolve_live_timestamp(100, 50_000, 200).expect("clamped clock"),
            30_200
        );
        assert!(matches!(
            resolve_live_timestamp(30_201, 200, 200),
            Err(ResidentRuntimeServiceError::ClockAhead { .. })
        ));
    }
}
