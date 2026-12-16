//! Resident, worker-owned Account Patricia subtrees.
//!
//! The coordinator owns only the compact three-level commitment above 4096
//! logical shards. Every value and every node below that boundary is moved into
//! one permanent actor thread during restore and stays there. A phase sends one
//! typed batch to each active worker and receives ordinary results plus the
//! value-free descriptors of shards that changed.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;
use std::sync::Barrier;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

#[cfg(test)]
use xln_rscore_protocol::PersistentRadixOverlayWork;
use xln_rscore_protocol::{
    PERSISTENT_RADIX_SHARD_COUNT, PersistentRadixMapError, PersistentRadixShard,
    PersistentRadixShardCoordinator, PersistentRadixShardDescriptor, PersistentRadixShardOverlay,
};

use super::{AccountShardPlan, ResidentWorkerPool, duration_nanos, logical_account_shard};
use crate::{AccountId, BatchError};

#[derive(Clone)]
struct ResidentLogicalShard<V> {
    base: PersistentRadixShard<V>,
    inbound: Option<PersistentRadixShard<V>>,
    candidate: Option<PersistentRadixShard<V>>,
    checkpoint: PersistentRadixShard<V>,
}

struct ResidentWorkerState<V> {
    shards: BTreeMap<usize, ResidentLogicalShard<V>>,
    rollback: Option<ResidentWorkerRollback<V>>,
    checkpoint_dirty: BTreeSet<AccountId>,
    checkpoint_forced: BTreeSet<AccountId>,
}

struct ResidentWorkerRollback<V> {
    phase: u64,
    /// The exact pre-phase representation of every touched shard. `None`
    /// means the shard was not materialized before this phase, so rollback
    /// must remove a lazily-created resident instead of retaining an empty one.
    shards: BTreeMap<usize, Option<ResidentLogicalShard<V>>>,
    /// Ordinary phases do not mutate checkpoint tracking until after the
    /// success barrier, so copying the ever-growing dirty sets every phase is
    /// pure waste. Only a checkpoint ACK clears them during the transactional
    /// phase and therefore needs a rollback copy.
    checkpoint_tracking: Option<(BTreeSet<AccountId>, BTreeSet<AccountId>)>,
}

#[cfg(test)]
#[derive(Debug, PartialEq, Eq)]
struct ResidentShardSnapshot {
    index: usize,
    base: PersistentRadixShardDescriptor,
    inbound: Option<PersistentRadixShardDescriptor>,
    candidate: Option<PersistentRadixShardDescriptor>,
}

struct ShardSeedBatch<V> {
    shard: usize,
    entries: Vec<(AccountId, V, [u8; 32])>,
}

struct ShardMutationBatch<T> {
    shard: usize,
    entries: Vec<(usize, AccountId, T)>,
}

struct WorkerMutationBatch<T> {
    phase: u64,
    mode: WorkerPhase,
    reconcile: Vec<usize>,
    /// Shards whose commitment is required at this phase boundary. Mutation
    /// and commitment are deliberately separate: inbound phases leave this
    /// empty, while the final outbound phase seals the union of all shards
    /// touched anywhere in the Entity frame.
    describe: Vec<usize>,
    shards: Vec<ShardMutationBatch<T>>,
    control: Arc<PhaseControl>,
    allow_change: bool,
}

struct WorkerMutationReply<R> {
    /// `(input position, account, post-phase value digest, result)`. The
    /// digest is the exact stored leaf commitment after this phase: the Put
    /// `value_digest` for changed rows, the resident stored digest for kept
    /// rows. Callers may therefore materialize leaves from the same reply
    /// without a second read visit.
    rows: Vec<(usize, AccountId, [u8; 32], R)>,
    changed: Vec<AccountId>,
    envelope_changed: Vec<AccountId>,
    descriptors: Vec<PersistentRadixShardDescriptor>,
    metrics: Vec<ShardPhaseMetric>,
    /// Wall time the worker spent on this phase before the shared barrier.
    work_wall: Duration,
    /// Wall time the worker spent blocked at the phase barrier behind the
    /// slowest worker. Zero for the straggler itself.
    barrier_wait: Duration,
    /// Rollback/commit bookkeeping after every active worker reached the barrier.
    finish_wall: Duration,
    /// Persistent shard-root handle clones during head reconciliation. These
    /// are O(1) Arc-root snapshots, not cloned Account values or bytes.
    shard_handle_clones: u64,
    /// Pure observability sampled on this permanent resident worker thread.
    ecdsa_recovery: xln_rscore_engine::EcdsaRecoveryProfileSnapshot,
}

/// Stable observability label for one resident phase. Never participates in
/// committed state or deterministic output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccountPhaseKind {
    Inbound,
    OutboundReset,
    OutboundFailedHtlcFollowup,
    OutboundSettlementHankoAttach,
}

impl AccountPhaseKind {
    fn index(self) -> usize {
        match self {
            AccountPhaseKind::Inbound => 0,
            AccountPhaseKind::OutboundReset => 1,
            AccountPhaseKind::OutboundFailedHtlcFollowup => 2,
            AccountPhaseKind::OutboundSettlementHankoAttach => 3,
        }
    }

    fn is_continuation(self) -> bool {
        matches!(
            self,
            AccountPhaseKind::OutboundFailedHtlcFollowup
                | AccountPhaseKind::OutboundSettlementHankoAttach
        )
    }
}

/// Existing outbound-candidate continuations have different protocol owners.
/// Keeping the reason at the call site prevents one aggregate timing bucket
/// from hiding whether failed routing or post-certification settlement costs
/// the extra worker wave. This label is observability-only.
#[derive(Clone, Copy)]
pub(crate) enum OutboundContinuationKind {
    FailedHtlcFollowup,
    SettlementHankoAttach,
}

impl OutboundContinuationKind {
    fn phase(self) -> AccountPhaseKind {
        match self {
            Self::FailedHtlcFollowup => AccountPhaseKind::OutboundFailedHtlcFollowup,
            Self::SettlementHankoAttach => AccountPhaseKind::OutboundSettlementHankoAttach,
        }
    }
}

/// Wall-clock observability for one resident phase kind, accumulated over the
/// whole replay and serialized once after it. Duration sums are observability
/// only: worker replies keep their deterministic positional order, so these
/// counters can never change committed roots or replay parity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountPhaseMetric {
    pub kind: AccountPhaseKind,
    pub invocations: u64,
    pub coordinator_wall_nanos: u64,
    pub coordinator_pre_dispatch_nanos: u64,
    pub run_lanes_wall_nanos: u64,
    pub coordinator_post_join_nanos: u64,
    pub worker_samples: u64,
    pub worker_work_sum_nanos: u64,
    pub worker_work_max_nanos: u64,
    pub worker_critical_path_nanos: u64,
    pub worker_phase_span_nanos: u64,
    pub coordinator_dispatch_join_nanos: u64,
    pub worker_barrier_wait_sum_nanos: u64,
    pub worker_barrier_wait_max_nanos: u64,
    pub worker_rows: Vec<u64>,
    pub worker_work_nanos: Vec<u64>,
    pub ecdsa_recovery_calls: u64,
    pub ecdsa_recovery_exact_repeats: u64,
    pub ecdsa_recovery_wall_nanos: u64,
    pub worker_ecdsa_recovery_calls: Vec<u64>,
    pub worker_ecdsa_recovery_exact_repeats: Vec<u64>,
    pub worker_ecdsa_recovery_wall_nanos: Vec<u64>,
    pub coordinator_fold_nanos: u64,
    pub touched_rows: u64,
    pub touched_shards: u64,
    pub workers_with_work: u64,
    pub shard_handle_clones: u64,
    pub candidate_base_reads: u64,
    pub continuation_rounds: u64,
    pub restart_rounds: u64,
}

impl AccountPhaseMetric {
    fn new(kind: AccountPhaseKind, worker_count: usize) -> Self {
        Self {
            kind,
            invocations: 0,
            coordinator_wall_nanos: 0,
            coordinator_pre_dispatch_nanos: 0,
            run_lanes_wall_nanos: 0,
            coordinator_post_join_nanos: 0,
            worker_samples: 0,
            worker_work_sum_nanos: 0,
            worker_work_max_nanos: 0,
            worker_critical_path_nanos: 0,
            worker_phase_span_nanos: 0,
            coordinator_dispatch_join_nanos: 0,
            worker_barrier_wait_sum_nanos: 0,
            worker_barrier_wait_max_nanos: 0,
            worker_rows: vec![0; worker_count],
            worker_work_nanos: vec![0; worker_count],
            ecdsa_recovery_calls: 0,
            ecdsa_recovery_exact_repeats: 0,
            ecdsa_recovery_wall_nanos: 0,
            worker_ecdsa_recovery_calls: vec![0; worker_count],
            worker_ecdsa_recovery_exact_repeats: vec![0; worker_count],
            worker_ecdsa_recovery_wall_nanos: vec![0; worker_count],
            coordinator_fold_nanos: 0,
            touched_rows: 0,
            touched_shards: 0,
            workers_with_work: 0,
            shard_handle_clones: 0,
            candidate_base_reads: 0,
            continuation_rounds: 0,
            restart_rounds: 0,
        }
    }
}

struct ShardPhaseMetric {
    shard: usize,
    items: usize,
    work_elapsed: Duration,
    fold_leaves: usize,
    fold_elapsed: Duration,
}

struct PhaseControl {
    barrier: Barrier,
    failed: AtomicBool,
}

impl PhaseControl {
    fn new(active_workers: usize) -> Self {
        Self {
            barrier: Barrier::new(active_workers.max(1)),
            failed: AtomicBool::new(false),
        }
    }
}

fn phase_kind(mode: WorkerPhase) -> AccountPhaseKind {
    match mode {
        WorkerPhase::Inbound { .. } => AccountPhaseKind::Inbound,
        WorkerPhase::OutboundReset => AccountPhaseKind::OutboundReset,
        WorkerPhase::OutboundContinue(kind) => kind.phase(),
    }
}

#[derive(Clone, Copy)]
enum WorkerPhase {
    Inbound {
        head: ReconcileHead,
        checkpoint_ack: bool,
    },
    OutboundReset,
    OutboundContinue(OutboundContinuationKind),
}

#[derive(Clone, Copy)]
enum ReconcileHead {
    Base,
    Inbound,
    Candidate,
}

#[derive(Clone, Copy)]
struct PendingCheckpoint {
    revision: u64,
    accounts_root: [u8; 32],
}

/// The only choices an Account operation can make about its resident value.
pub(crate) enum ResidentAccountAction<V, R> {
    Keep(R),
    /// Replace an existing resident value without deriving its commitment.
    /// This is valid only inside an unsealed Entity frame; a later outbound
    /// seal must replace the placeholder digest before any root is requested.
    PutUnsealed {
        value: V,
        result: R,
    },
    Put {
        value: V,
        value_digest: [u8; 32],
        result: R,
    },
}

#[derive(Debug)]
pub(crate) struct ResidentAccountBatch<R> {
    pub(crate) revision: u64,
    pub(crate) accounts_root: [u8; 32],
    /// `(account, post-phase leaf digest, result)` in exact input order.
    pub(crate) rows: Vec<(AccountId, [u8; 32], R)>,
}

#[derive(Debug)]
pub(crate) struct ResidentUnsealedAccountBatch<R> {
    pub(crate) revision: u64,
    /// `(account, stored leaf digest, result)` in exact input order. The
    /// digest is not a post-phase commitment for changed rows; callers of the
    /// unsealed path must request the final Account root after proposals.
    pub(crate) rows: Vec<(AccountId, [u8; 32], R)>,
}

#[derive(Debug)]
pub(crate) struct ResidentCheckpointBatch<R> {
    pub(crate) base_revision: u64,
    pub(crate) revision: u64,
    pub(crate) accounts_root: [u8; 32],
    pub(crate) rows: Vec<(AccountId, R)>,
    pub(crate) removed: Vec<AccountId>,
}

/// A single coordinator with permanently resident worker-owned subtrees.
pub(crate) struct ResidentAccountForest<V> {
    workers: ResidentWorkerPool<ResidentWorkerState<V>>,
    plan: AccountShardPlan,
    base_top: PersistentRadixShardCoordinator,
    inbound_top: Option<PersistentRadixShardOverlay>,
    candidate_top: Option<PersistentRadixShardOverlay>,
    base_revision: u64,
    inbound_revision: Option<u64>,
    candidate_revision: Option<u64>,
    inbound_shards: BTreeSet<usize>,
    candidate_shards: BTreeSet<usize>,
    checkpoint_workers: BTreeSet<usize>,
    checkpoint_revision: u64,
    pending_checkpoint: Option<PendingCheckpoint>,
    phase: u64,
    phase_totals: [AccountPhaseMetric; 4],
    last_outbound_kind: Option<AccountPhaseKind>,
    entity_worker_items: Vec<u64>,
    entity_worker_nanos: Vec<u64>,
    entity_stage_invocations: u64,
}

impl<V: Clone + Send + Sync + 'static> ResidentAccountForest<V> {
    pub(crate) fn restore(
        worker_count: usize,
        revision: u64,
        entries: Vec<(AccountId, V, [u8; 32])>,
    ) -> Result<Self, BatchError> {
        Self::restore_with_checkpoint(worker_count, revision, entries, false)
    }

    pub(crate) fn import_existing(
        worker_count: usize,
        entries: Vec<(AccountId, V, [u8; 32])>,
    ) -> Result<Self, BatchError> {
        Self::restore_with_checkpoint(worker_count, 0, entries, true)
    }

    fn restore_with_checkpoint(
        worker_count: usize,
        revision: u64,
        entries: Vec<(AccountId, V, [u8; 32])>,
        import_existing: bool,
    ) -> Result<Self, BatchError> {
        let mut shard_weights = vec![0_u64; PERSISTENT_RADIX_SHARD_COUNT];
        for (account_id, _, _) in &entries {
            let shard = logical_account_shard(*account_id);
            shard_weights[shard] =
                shard_weights[shard]
                    .checked_add(1)
                    .ok_or_else(|| BatchError::AccountsTree {
                        account_id: *account_id,
                        detail: "ACCOUNT_SHARD_WEIGHT_OVERFLOW".to_string(),
                    })?;
        }
        let plan = AccountShardPlan::weighted(worker_count, &shard_weights)?;
        let states = (0..worker_count)
            .map(|_| ResidentWorkerState {
                shards: BTreeMap::new(),
                rollback: None,
                checkpoint_dirty: BTreeSet::new(),
                checkpoint_forced: BTreeSet::new(),
            })
            .collect::<Vec<_>>();
        let mut descriptors = Vec::with_capacity(PERSISTENT_RADIX_SHARD_COUNT);
        for shard in 0..PERSISTENT_RADIX_SHARD_COUNT {
            let state = PersistentRadixShard::<V>::empty(shard)
                .map_err(|error| forest_error(AccountId::from_bytes([0; 32]), error))?;
            descriptors.push(state.descriptor());
        }
        let mut workers = ResidentWorkerPool::start("rscore-account-resident", states)?;

        let mut seen = BTreeSet::new();
        let mut buckets = BTreeMap::<usize, Vec<(AccountId, V, [u8; 32])>>::new();
        for (account_id, value, digest) in entries {
            if !seen.insert(account_id) {
                return Err(BatchError::DuplicateAccount(account_id));
            }
            buckets
                .entry(logical_account_shard(account_id))
                .or_default()
                .push((account_id, value, digest));
        }
        let mut lanes = empty_lanes(worker_count);
        for (shard, entries) in buckets {
            lanes[plan.worker(shard)].push(ShardSeedBatch { shard, entries });
        }
        let seeded = workers.run_lanes(lanes, move |state, batch| {
            if import_existing {
                state
                    .checkpoint_dirty
                    .extend(batch.entries.iter().map(|(account_id, _, _)| *account_id));
            }
            let resident = resident_shard_mut(state, batch.shard)?;
            let entries = batch
                .entries
                .into_iter()
                .map(|(account_id, value, digest)| (account_id.as_bytes().to_vec(), value, digest))
                .collect();
            resident.base = resident
                .base
                .updated_batch(entries)
                .map_err(|error| forest_error(zero_account(), error))?;
            if !import_existing {
                resident.checkpoint = resident.base.clone();
            }
            Ok::<_, BatchError>(resident.base.descriptor())
        })?;
        for descriptor in seeded.into_iter().flatten() {
            let descriptor = descriptor?;
            let index = descriptor.index();
            descriptors[index] = descriptor;
        }
        let top = PersistentRadixShardCoordinator::from_descriptors(descriptors)
            .map_err(|error| forest_error(AccountId::from_bytes([0; 32]), error))?;
        let checkpoint_workers = if import_existing {
            seen.iter()
                .map(|account_id| plan.worker(logical_account_shard(*account_id)))
                .collect()
        } else {
            BTreeSet::new()
        };
        Ok(Self {
            workers,
            plan,
            base_top: top,
            inbound_top: None,
            candidate_top: None,
            base_revision: revision,
            inbound_revision: None,
            candidate_revision: None,
            inbound_shards: BTreeSet::new(),
            candidate_shards: BTreeSet::new(),
            checkpoint_workers,
            checkpoint_revision: revision,
            pending_checkpoint: None,
            phase: 0,
            phase_totals: [
                AccountPhaseMetric::new(AccountPhaseKind::Inbound, worker_count),
                AccountPhaseMetric::new(AccountPhaseKind::OutboundReset, worker_count),
                AccountPhaseMetric::new(AccountPhaseKind::OutboundFailedHtlcFollowup, worker_count),
                AccountPhaseMetric::new(
                    AccountPhaseKind::OutboundSettlementHankoAttach,
                    worker_count,
                ),
            ],
            last_outbound_kind: None,
            entity_worker_items: vec![0; worker_count],
            entity_worker_nanos: vec![0; worker_count],
            entity_stage_invocations: 0,
        })
    }

    pub(crate) fn worker_count(&self) -> usize {
        self.workers.worker_count()
    }

    /// Run independent, stateless batches on the resident worker threads.
    /// Contiguous lanes and worker-index reply order preserve input order;
    /// no Account value is read or mutated by the callback.
    pub(crate) fn map_stateless_ordered<T, R, F>(
        &mut self,
        items: Vec<T>,
        apply: F,
    ) -> Result<Vec<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(T) -> R + Send + Sync + 'static,
    {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        if self.workers.worker_count() == 1 || items.len() == 1 {
            return Ok(items.into_iter().map(apply).collect());
        }
        let lane_size = items.len().div_ceil(self.workers.worker_count());
        let mut items = items.into_iter();
        let lanes = (0..self.workers.worker_count())
            .map(|_| items.by_ref().take(lane_size).collect::<Vec<_>>())
            .collect::<Vec<_>>();
        Ok(self
            .workers
            .run_lanes(lanes, move |_state, item| apply(item))?
            .into_iter()
            .flatten()
            .collect())
    }

    /// Run one Entity-owned shard stage on the resident worker set and retain
    /// exact per-worker work counts/times. These counters are observability
    /// only; lane order and returned values are identical to
    /// `map_stateless_ordered`.
    pub(crate) fn map_entity_stage_ordered<T, R, F>(
        &mut self,
        items: Vec<T>,
        apply: F,
    ) -> Result<Vec<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(T) -> R + Send + Sync + 'static,
    {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        self.entity_stage_invocations = self.entity_stage_invocations.saturating_add(1);
        // Entity-owned jobs carry no resident Account state. Actors claim
        // indices dynamically, while the pool restores fixed result slots.
        let stage = self.workers.run_stateless_indexed(items, apply)?;
        for (total, items) in self.entity_worker_items.iter_mut().zip(stage.worker_items) {
            *total = total.saturating_add(items);
        }
        for (total, nanos) in self.entity_worker_nanos.iter_mut().zip(stage.worker_nanos) {
            *total = total.saturating_add(nanos);
        }
        Ok(stage.rows)
    }

    pub(crate) fn len(&self) -> usize {
        self.candidate_top
            .as_ref()
            .or(self.inbound_top.as_ref())
            .map_or(self.base_top.len(), PersistentRadixShardOverlay::len)
    }

    pub(crate) fn accounts_root(&self) -> [u8; 32] {
        self.candidate_top
            .as_ref()
            .or(self.inbound_top.as_ref())
            .map_or(
                self.base_top.root_hash(),
                PersistentRadixShardOverlay::root_hash,
            )
    }

    pub(crate) fn revision(&self) -> u64 {
        self.active_revision()
    }

    pub(crate) fn metrics(&self) -> Vec<super::AccountShardMetric> {
        self.plan.metrics()
    }

    /// Accumulated wall-clock observability per resident phase kind.
    pub(crate) fn phase_metrics(&self) -> Vec<AccountPhaseMetric> {
        self.phase_totals.to_vec()
    }

    pub(crate) fn entity_worker_metrics(&self) -> (&[u64], &[u64]) {
        (&self.entity_worker_items, &self.entity_worker_nanos)
    }

    pub(crate) fn entity_stage_invocations(&self) -> u64 {
        self.entity_stage_invocations
    }

    pub(crate) fn expected_uses_candidate(
        &self,
        expected_root: [u8; 32],
    ) -> Result<bool, BatchError> {
        Ok(matches!(
            self.reconcile_head(expected_root)?.0,
            ReconcileHead::Candidate
        ))
    }

    /// Discard the open Entity frame and restore the parent-selected base.
    ///
    /// The first inbound phase already promotes or rejects the previous
    /// candidate named by the parent. That selected head is now `base`; only
    /// this frame's inbound/candidate overlays are discarded here.
    pub(crate) fn abort_entity_round(&mut self) -> Result<(), BatchError> {
        if self.inbound_revision.is_none() {
            return Ok(());
        }
        let reconcile = self
            .inbound_shards
            .union(&self.candidate_shards)
            .copied()
            .collect::<BTreeSet<_>>();
        let empty = empty_lanes(self.workers.worker_count());
        self.run_phase::<(), (), _>(
            WorkerPhase::Inbound {
                head: ReconcileHead::Base,
                checkpoint_ack: false,
            },
            empty,
            reconcile,
            BTreeSet::new(),
            |_account_id, _current, ()| Err(BatchError::EntityRoundMissing),
            PhaseStart {
                revision: self.base_revision,
                checkpoint_ack: false,
            },
        )?;
        self.inbound_top = None;
        self.inbound_revision = None;
        self.candidate_top = None;
        self.candidate_revision = None;
        self.inbound_shards.clear();
        self.candidate_shards.clear();
        Ok(())
    }

    /// Reconcile the prior parent head, then apply all inbound Account inputs
    /// in exactly one worker join. A prior outbound candidate is promoted only
    /// when `expected_root` names it; naming the base rolls it back.
    pub(crate) fn apply_inbound<T, R, F>(
        &mut self,
        expected_root: [u8; 32],
        entries: Vec<(AccountId, T)>,
        apply: F,
    ) -> Result<ResidentAccountBatch<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: for<'a> Fn(
                AccountId,
                Option<&'a V>,
                T,
            ) -> Result<ResidentAccountAction<V, R>, BatchError>
            + Send
            + Sync
            + 'static,
    {
        let pending_checkpoint = self.pending_checkpoint;
        let checkpoint_ack =
            pending_checkpoint.is_some_and(|pending| pending.accounts_root == expected_root);
        let (head, start_revision) = self.reconcile_head(expected_root)?;
        let reconcile = self
            .inbound_shards
            .union(&self.candidate_shards)
            .copied()
            .collect();
        let (worker_batches, inbound_shards) = self.worker_batches(entries)?;
        let (reply, inbound_revision) = self.run_phase(
            WorkerPhase::Inbound {
                head,
                checkpoint_ack,
            },
            worker_batches,
            reconcile,
            inbound_shards.clone(),
            apply,
            PhaseStart {
                revision: start_revision,
                checkpoint_ack,
            },
        )?;
        let fold_started = Instant::now();
        if matches!(head, ReconcileHead::Candidate) {
            let candidate = self
                .candidate_top
                .as_ref()
                .ok_or(BatchError::EntityRoundMissing)?;
            self.base_top
                .apply_sparse_overlay(candidate)
                .map_err(|error| forest_error(zero_account(), error))?;
        }
        let inbound_top = if matches!(head, ReconcileHead::Inbound) {
            self.base_top.sparse_overlay(
                Some(
                    self.inbound_top
                        .as_ref()
                        .ok_or(BatchError::EntityRoundMissing)?,
                ),
                reply.descriptors,
            )
        } else {
            self.base_top.sparse_overlay(None, reply.descriptors)
        }
        .map_err(|error| forest_error(zero_account(), error))?;
        self.phase_totals[AccountPhaseKind::Inbound.index()].coordinator_fold_nanos = self
            .phase_totals[AccountPhaseKind::Inbound.index()]
        .coordinator_fold_nanos
        .saturating_add(duration_nanos(fold_started.elapsed()));
        let batch = ResidentAccountBatch {
            revision: inbound_revision,
            accounts_root: inbound_top.root_hash(),
            rows: reply
                .rows
                .into_iter()
                .map(|(_, account_id, digest, row)| (account_id, digest, row))
                .collect(),
        };
        if !matches!(head, ReconcileHead::Inbound) {
            self.base_revision = start_revision;
        }
        self.inbound_top = Some(inbound_top);
        self.inbound_revision = Some(inbound_revision);
        self.candidate_top = None;
        self.candidate_revision = None;
        if matches!(head, ReconcileHead::Inbound) {
            self.inbound_shards.extend(inbound_shards);
        } else {
            self.inbound_shards = inbound_shards;
        }
        self.candidate_shards.clear();
        if checkpoint_ack {
            self.checkpoint_revision = pending_checkpoint
                .ok_or(BatchError::EntityRoundMissing)?
                .revision;
        }
        if pending_checkpoint.is_some() {
            self.pending_checkpoint = None;
        }
        Ok(batch)
    }

    /// Start one Entity frame without materializing any Account shard root.
    /// The final outbound phase seals every shard touched by this and any
    /// continuation call. This mirrors the canonical TypeScript worker path:
    /// `needShardRoot=false` for ingress, `true` for proposals.
    pub(crate) fn apply_inbound_unsealed<T, R, F>(
        &mut self,
        expected_root: [u8; 32],
        entries: Vec<(AccountId, T)>,
        apply: F,
    ) -> Result<ResidentUnsealedAccountBatch<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: for<'a> Fn(
                AccountId,
                Option<&'a V>,
                T,
            ) -> Result<ResidentAccountAction<V, R>, BatchError>
            + Send
            + Sync
            + 'static,
    {
        let pending_checkpoint = self.pending_checkpoint;
        let checkpoint_ack =
            pending_checkpoint.is_some_and(|pending| pending.accounts_root == expected_root);
        let (head, start_revision) = self.reconcile_head(expected_root)?;
        let reconcile = self
            .inbound_shards
            .union(&self.candidate_shards)
            .copied()
            .collect();
        let (worker_batches, inbound_shards) = self.worker_batches(entries)?;
        let (reply, inbound_revision) = self.run_phase(
            WorkerPhase::Inbound {
                head,
                checkpoint_ack,
            },
            worker_batches,
            reconcile,
            BTreeSet::new(),
            apply,
            PhaseStart {
                revision: start_revision,
                checkpoint_ack,
            },
        )?;
        if matches!(head, ReconcileHead::Candidate) {
            let candidate = self
                .candidate_top
                .as_ref()
                .ok_or(BatchError::EntityRoundMissing)?;
            self.base_top
                .apply_sparse_overlay(candidate)
                .map_err(|error| forest_error(zero_account(), error))?;
        }
        if !matches!(head, ReconcileHead::Inbound) {
            self.base_revision = start_revision;
        }
        self.inbound_top = None;
        self.inbound_revision = Some(inbound_revision);
        self.candidate_top = None;
        self.candidate_revision = None;
        if matches!(head, ReconcileHead::Inbound) {
            self.inbound_shards.extend(inbound_shards);
        } else {
            self.inbound_shards = inbound_shards;
        }
        self.candidate_shards.clear();
        if checkpoint_ack {
            self.checkpoint_revision = pending_checkpoint
                .ok_or(BatchError::EntityRoundMissing)?
                .revision;
        }
        if pending_checkpoint.is_some() {
            self.pending_checkpoint = None;
        }
        Ok(ResidentUnsealedAccountBatch {
            revision: inbound_revision,
            rows: reply
                .rows
                .into_iter()
                .map(|(_, account_id, digest, row)| (account_id, digest, row))
                .collect(),
        })
    }

    /// Continue the open unsealed inbound state after interleaved Entity work.
    /// No expected root is needed because this is one in-process Entity frame.
    pub(crate) fn apply_inbound_continue_unsealed<T, R, F>(
        &mut self,
        entries: Vec<(AccountId, T)>,
        apply: F,
    ) -> Result<ResidentUnsealedAccountBatch<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: for<'a> Fn(
                AccountId,
                Option<&'a V>,
                T,
            ) -> Result<ResidentAccountAction<V, R>, BatchError>
            + Send
            + Sync
            + 'static,
    {
        let start_revision = self
            .inbound_revision
            .ok_or(BatchError::EntityRoundMissing)?;
        let (worker_batches, inbound_shards) = self.worker_batches(entries)?;
        let (reply, inbound_revision) = self.run_phase(
            WorkerPhase::Inbound {
                head: ReconcileHead::Inbound,
                checkpoint_ack: false,
            },
            worker_batches,
            BTreeSet::new(),
            BTreeSet::new(),
            apply,
            PhaseStart {
                revision: start_revision,
                checkpoint_ack: false,
            },
        )?;
        self.inbound_revision = Some(inbound_revision);
        self.inbound_shards.extend(inbound_shards);
        Ok(ResidentUnsealedAccountBatch {
            revision: inbound_revision,
            rows: reply
                .rows
                .into_iter()
                .map(|(_, account_id, digest, row)| (account_id, digest, row))
                .collect(),
        })
    }

    /// Apply all proposals from the immutable post-inbound snapshots in one
    /// worker join. Repeating this call never stacks on the prior candidate.
    pub(crate) fn apply_outbound<T, R, F>(
        &mut self,
        entries: Vec<(AccountId, T)>,
        apply: F,
    ) -> Result<ResidentAccountBatch<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: for<'a> Fn(
                AccountId,
                Option<&'a V>,
                T,
            ) -> Result<ResidentAccountAction<V, R>, BatchError>
            + Send
            + Sync
            + 'static,
    {
        self.apply_outbound_phase(entries, apply, None)
    }

    /// Append another proposal batch to the current outbound candidate.
    /// Unlike `apply_outbound`, this deliberately retains earlier candidate
    /// updates and folds only the newly dirty shard descriptors.
    pub(crate) fn apply_outbound_continue<T, R, F>(
        &mut self,
        continuation: OutboundContinuationKind,
        entries: Vec<(AccountId, T)>,
        apply: F,
    ) -> Result<ResidentAccountBatch<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: for<'a> Fn(
                AccountId,
                Option<&'a V>,
                T,
            ) -> Result<ResidentAccountAction<V, R>, BatchError>
            + Send
            + Sync
            + 'static,
    {
        self.apply_outbound_phase(entries, apply, Some(continuation))
    }

    /// Read final candidate values and their pre-inbound bases on the owning
    /// workers. No Account value, replica or Patricia node crosses to the
    /// coordinator; only callback results do.
    pub(crate) fn read_outbound<T, R, F>(
        &mut self,
        entries: Vec<(AccountId, T)>,
        read: F,
    ) -> Result<Vec<(AccountId, R)>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(AccountId, &V, Option<&V>, T) -> Result<R, BatchError> + Send + Sync + 'static,
    {
        // An unsealed inbound phase intentionally has no top-level
        // commitment yet, but its worker-resident values are already the
        // authoritative candidate for same-frame Entity point reads.
        if self.inbound_revision.is_none() {
            return Err(BatchError::EntityRoundMissing);
        }
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let (lanes, _) = self.worker_batches(entries)?;
        let replies = self.workers.run_lanes(lanes, move |state, batch| {
            read_worker_batch(state, batch, &read)
        })?;
        let mut rows = Vec::new();
        let mut first_error = None;
        for result in replies.into_iter().flatten() {
            match result {
                Ok(batch_rows) => rows.extend(batch_rows),
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        if let Some(error) = first_error {
            return Err(error);
        }
        let rows = restore_positioned_rows(rows)?;
        // Every materialized row performs one candidate read plus one base
        // read on the owning worker. Attribute it to the round's outbound
        // phase kind; pre-outbound capacity probes fall back to Inbound.
        let kind = self.last_outbound_kind.unwrap_or(AccountPhaseKind::Inbound);
        self.phase_totals[kind.index()].candidate_base_reads = self.phase_totals[kind.index()]
            .candidate_base_reads
            .saturating_add(rows.len() as u64);
        Ok(rows)
    }

    /// Point-read compact projections from the current resident head outside
    /// an Entity transition. Operator/bootstrap queries use this instead of
    /// materializing Account replicas or maintaining a second read model.
    pub(crate) fn read_head<T, R, F>(
        &mut self,
        entries: Vec<(AccountId, T)>,
        read: F,
    ) -> Result<Vec<(AccountId, R)>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(AccountId, &V, T) -> Result<R, BatchError> + Send + Sync + 'static,
    {
        self.read_projected_head(entries, None, read)
    }

    /// Read only the parent-selected root; a newer uncommitted candidate must
    /// never decide whether a committed Account can wake.
    pub(crate) fn read_selected<T, R, F>(
        &mut self,
        expected_root: [u8; 32],
        entries: Vec<(AccountId, T)>,
        read: F,
    ) -> Result<Vec<(AccountId, R)>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(AccountId, &V, T) -> Result<R, BatchError> + Send + Sync + 'static,
    {
        let head = self.reconcile_head(expected_root)?.0;
        self.read_projected_head(entries, Some(head), read)
    }

    fn read_projected_head<T, R, F>(
        &mut self,
        entries: Vec<(AccountId, T)>,
        head: Option<ReconcileHead>,
        read: F,
    ) -> Result<Vec<(AccountId, R)>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: Fn(AccountId, &V, T) -> Result<R, BatchError> + Send + Sync + 'static,
    {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let (lanes, _) = self.worker_batches(entries)?;
        let replies = self.workers.run_lanes(lanes, move |state, batch| {
            read_head_worker_batch(state, batch, head, &read)
        })?;
        let mut rows = Vec::new();
        for reply in replies.into_iter().flatten() {
            rows.extend(reply?);
        }
        restore_positioned_rows(rows)
    }

    /// Read one compact projection for every Account at the active head.
    /// Values remain resident in their workers; only the callback result
    /// crosses the worker boundary. Checkpoint metadata uses this to bind the
    /// complete signer configuration, including Accounts that were unchanged
    /// since the previous checkpoint.
    pub(crate) fn read_all<R, F>(&mut self, read: F) -> Result<Vec<(AccountId, R)>, BatchError>
    where
        R: Send + 'static,
        F: Fn(AccountId, &V) -> Result<R, BatchError> + Send + Sync + 'static,
    {
        let lanes = (0..self.workers.worker_count()).map(|_| vec![()]).collect();
        let replies = self.workers.run_lanes(lanes, move |state, ()| {
            let mut rows = Vec::new();
            for resident in state.shards.values() {
                for (key, value) in active_resident_shard(resident).iter() {
                    let account_id = AccountId::from_key(key);
                    rows.push((account_id, read(account_id, value)?));
                }
            }
            Ok::<_, BatchError>(rows)
        })?;
        let mut rows = Vec::new();
        for reply in replies.into_iter().flatten() {
            rows.extend(reply?);
        }
        rows.sort_by_key(|(account_id, _)| *account_id);
        Ok(rows)
    }

    /// Export the exact Account rows changed since the last durable Runtime
    /// checkpoint, without moving Account values out of their worker.
    ///
    /// Export is non-acknowledging: repeated calls always diff from the last
    /// durable baseline. The latest successful export becomes pending, and a
    /// later inbound visit implicitly acknowledges it only when the parent
    /// names that exact exported root. This permits several Entity rounds in
    /// one Runtime frame without losing cumulative changes.
    pub(crate) fn export_checkpoint_dirty<R, F>(
        &mut self,
        read: F,
    ) -> Result<ResidentCheckpointBatch<R>, BatchError>
    where
        R: Send + 'static,
        F: Fn(AccountId, &V, Option<&V>) -> Result<R, BatchError> + Send + Sync + 'static,
    {
        let base_revision = self.checkpoint_revision;
        let accounts_root = self.accounts_root();
        let revision = self.revision();
        if self.checkpoint_workers.is_empty() {
            self.pending_checkpoint = Some(PendingCheckpoint {
                revision,
                accounts_root,
            });
            return Ok(ResidentCheckpointBatch {
                base_revision,
                revision,
                accounts_root,
                rows: Vec::new(),
                removed: Vec::new(),
            });
        }

        let lanes = (0..self.workers.worker_count())
            .map(|worker| {
                self.checkpoint_workers
                    .contains(&worker)
                    .then_some(())
                    .into_iter()
                    .collect()
            })
            .collect();
        let replies = self.workers.run_lanes(lanes, move |state, ()| {
            prepare_worker_checkpoint(state, &read)
        })?;
        let mut rows = Vec::new();
        let mut first_error = None;
        for result in replies.into_iter().flatten() {
            match result {
                Ok(worker_rows) => rows.extend(worker_rows),
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        if let Some(error) = first_error {
            return Err(error);
        }
        rows.sort_by_key(|(account_id, _)| *account_id);
        self.pending_checkpoint = Some(PendingCheckpoint {
            revision,
            accounts_root,
        });
        Ok(ResidentCheckpointBatch {
            base_revision,
            revision,
            accounts_root,
            rows,
            removed: Vec::new(),
        })
    }

    fn apply_outbound_phase<T, R, F>(
        &mut self,
        entries: Vec<(AccountId, T)>,
        apply: F,
        continuation: Option<OutboundContinuationKind>,
    ) -> Result<ResidentAccountBatch<R>, BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: for<'a> Fn(
                AccountId,
                Option<&'a V>,
                T,
            ) -> Result<ResidentAccountAction<V, R>, BatchError>
            + Send
            + Sync
            + 'static,
    {
        let continue_candidate = continuation.is_some();
        let start_revision = if continue_candidate {
            self.candidate_revision
                .ok_or(BatchError::EntityRoundMissing)?
        } else {
            self.inbound_revision
                .ok_or(BatchError::EntityRoundMissing)?
        };
        let reconcile = if continue_candidate {
            BTreeSet::new()
        } else {
            self.candidate_shards.clone()
        };
        let (worker_batches, touched) = self.worker_batches(entries)?;
        let mode = continuation.map_or(WorkerPhase::OutboundReset, WorkerPhase::OutboundContinue);
        // Restarting a fresh outbound candidate after this round already built
        // one is the explicit restart path back to the inbound head.
        let restart_round = !continue_candidate && self.candidate_revision.is_some();
        let describe = if continue_candidate {
            touched.clone()
        } else {
            self.inbound_shards.union(&touched).copied().collect()
        };
        let (reply, candidate_revision) = self.run_phase(
            mode,
            worker_batches,
            reconcile,
            describe,
            apply,
            PhaseStart {
                revision: start_revision,
                checkpoint_ack: false,
            },
        )?;
        let fold_started = Instant::now();
        let candidate_top = if continue_candidate {
            let parent = self
                .candidate_top
                .take()
                .ok_or(BatchError::EntityRoundMissing)?;
            self.base_top
                .sparse_overlay_owned(parent, reply.descriptors)
        } else if let Some(parent) = self.inbound_top.as_ref() {
            self.base_top
                .sparse_overlay(Some(parent), reply.descriptors)
        } else {
            self.base_top.sparse_overlay(None, reply.descriptors)
        }
        .map_err(|error| forest_error(zero_account(), error))?;
        let kind = phase_kind(mode);
        self.phase_totals[kind.index()].coordinator_fold_nanos = self.phase_totals[kind.index()]
            .coordinator_fold_nanos
            .saturating_add(duration_nanos(fold_started.elapsed()));
        if restart_round {
            self.phase_totals[AccountPhaseKind::OutboundReset.index()].restart_rounds += 1;
        }
        self.last_outbound_kind = Some(kind);
        let batch = ResidentAccountBatch {
            revision: candidate_revision,
            accounts_root: candidate_top.root_hash(),
            rows: reply
                .rows
                .into_iter()
                .map(|(_, account_id, digest, row)| (account_id, digest, row))
                .collect(),
        };
        self.candidate_top = Some(candidate_top);
        self.candidate_revision = Some(candidate_revision);
        if continue_candidate {
            self.candidate_shards.extend(touched);
        } else {
            self.candidate_shards = touched;
        }
        Ok(batch)
    }

    fn run_phase<T, R, F>(
        &mut self,
        mode: WorkerPhase,
        worker_batches: Vec<Vec<ShardMutationBatch<T>>>,
        reconcile: BTreeSet<usize>,
        describe: BTreeSet<usize>,
        apply: F,
        start: PhaseStart,
    ) -> Result<(WorkerMutationReply<R>, u64), BatchError>
    where
        T: Send + 'static,
        R: Send + 'static,
        F: for<'a> Fn(
                AccountId,
                Option<&'a V>,
                T,
            ) -> Result<ResidentAccountAction<V, R>, BatchError>
            + Send
            + Sync
            + 'static,
    {
        let PhaseStart {
            revision: start_revision,
            checkpoint_ack,
        } = start;
        let phase_started = Instant::now();
        let kind = phase_kind(mode);
        let phase_worker_rows = worker_batches
            .iter()
            .map(|lane| {
                lane.iter()
                    .map(|batch| batch.entries.len() as u64)
                    .sum::<u64>()
            })
            .collect::<Vec<_>>();
        let workers_with_batches = worker_batches
            .iter()
            .filter(|lane| !lane.is_empty())
            .count();
        let phase = self.next_phase()?;
        let mut reconcile_by_worker = empty_lanes(self.workers.worker_count());
        for shard in reconcile {
            reconcile_by_worker[self.plan.worker(shard)].push(shard);
        }
        let mut describe_by_worker = empty_lanes(self.workers.worker_count());
        for shard in describe {
            describe_by_worker[self.plan.worker(shard)].push(shard);
        }
        let checkpoint_workers = checkpoint_ack.then(|| self.checkpoint_workers.clone());
        let active_workers = worker_batches
            .iter()
            .zip(&reconcile_by_worker)
            .zip(&describe_by_worker)
            .enumerate()
            .map(|(worker, ((shards, reconcile), describe))| {
                !shards.is_empty()
                    || !reconcile.is_empty()
                    || !describe.is_empty()
                    || checkpoint_workers
                        .as_ref()
                        .is_some_and(|workers| workers.contains(&worker))
            })
            .collect::<Vec<_>>();
        let active = active_workers.iter().filter(|active| **active).count();
        let control = Arc::new(PhaseControl::new(active));
        let lanes = worker_batches
            .into_iter()
            .zip(reconcile_by_worker)
            .zip(describe_by_worker)
            .zip(active_workers)
            .map(|(((shards, reconcile), describe), active)| {
                if !active {
                    Vec::new()
                } else {
                    vec![WorkerMutationBatch {
                        allow_change: start_revision < u64::MAX,
                        control: Arc::clone(&control),
                        reconcile,
                        describe,
                        shards,
                        mode,
                        phase,
                    }]
                }
            })
            .collect();
        let run_lanes_started = Instant::now();
        let coordinator_pre_dispatch = run_lanes_started.duration_since(phase_started);
        let replies = self.workers.run_lanes(lanes, move |state, batch| {
            run_worker_phase(state, batch, &apply)
        })?;
        let post_join_started = Instant::now();
        let run_lanes_wall = post_join_started.duration_since(run_lanes_started);
        let mut worker_samples = 0_u64;
        let mut worker_work_sum = 0_u64;
        let mut worker_work_max = 0_u64;
        let mut worker_phase_span_max = 0_u64;
        let mut barrier_wait_sum = 0_u64;
        let mut barrier_wait_max = 0_u64;
        let mut shard_handle_clones = 0_u64;
        let mut phase_worker_work_nanos = vec![0_u64; self.workers.worker_count()];
        let mut phase_worker_ecdsa_recovery_calls = vec![0_u64; self.workers.worker_count()];
        let mut phase_worker_ecdsa_recovery_exact_repeats =
            vec![0_u64; self.workers.worker_count()];
        let mut phase_worker_ecdsa_recovery_wall_nanos = vec![0_u64; self.workers.worker_count()];
        for (worker, lane) in replies.iter().enumerate() {
            for reply in lane.iter().flatten() {
                worker_samples += 1;
                let work = duration_nanos(reply.work_wall);
                worker_work_sum = worker_work_sum.saturating_add(work);
                phase_worker_work_nanos[worker] =
                    phase_worker_work_nanos[worker].saturating_add(work);
                worker_work_max = worker_work_max.max(work);
                let wait = duration_nanos(reply.barrier_wait);
                barrier_wait_sum = barrier_wait_sum.saturating_add(wait);
                barrier_wait_max = barrier_wait_max.max(wait);
                worker_phase_span_max = worker_phase_span_max.max(
                    work.saturating_add(wait)
                        .saturating_add(duration_nanos(reply.finish_wall)),
                );
                shard_handle_clones = shard_handle_clones.saturating_add(reply.shard_handle_clones);
                phase_worker_ecdsa_recovery_calls[worker] = phase_worker_ecdsa_recovery_calls
                    [worker]
                    .saturating_add(reply.ecdsa_recovery.calls);
                phase_worker_ecdsa_recovery_exact_repeats[worker] =
                    phase_worker_ecdsa_recovery_exact_repeats[worker]
                        .saturating_add(reply.ecdsa_recovery.exact_repeats);
                phase_worker_ecdsa_recovery_wall_nanos[worker] =
                    phase_worker_ecdsa_recovery_wall_nanos[worker]
                        .saturating_add(reply.ecdsa_recovery.wall_nanos);
            }
        }
        let reply = collect_worker_replies(replies)?;
        if checkpoint_ack {
            self.checkpoint_workers.clear();
        }
        for account_id in &reply.changed {
            self.checkpoint_workers
                .insert(self.plan.worker(logical_account_shard(*account_id)));
        }
        for account_id in &reply.envelope_changed {
            self.checkpoint_workers
                .insert(self.plan.worker(logical_account_shard(*account_id)));
        }
        for metric in &reply.metrics {
            self.plan
                .record_work(metric.shard, metric.items, metric.work_elapsed);
            if metric.fold_leaves > 0 {
                self.plan
                    .record_fold(metric.shard, metric.fold_leaves, metric.fold_elapsed);
            }
        }
        let touched_shards = reply
            .metrics
            .iter()
            .map(|metric| metric.shard)
            .collect::<BTreeSet<usize>>()
            .len();
        let phase_finished = Instant::now();
        let coordinator_post_join = phase_finished.duration_since(post_join_started);
        let totals = &mut self.phase_totals[kind.index()];
        totals.invocations += 1;
        let coordinator_wall = duration_nanos(phase_finished.duration_since(phase_started));
        totals.coordinator_wall_nanos = totals
            .coordinator_wall_nanos
            .saturating_add(coordinator_wall);
        totals.coordinator_pre_dispatch_nanos = totals
            .coordinator_pre_dispatch_nanos
            .saturating_add(duration_nanos(coordinator_pre_dispatch));
        totals.run_lanes_wall_nanos = totals
            .run_lanes_wall_nanos
            .saturating_add(duration_nanos(run_lanes_wall));
        totals.coordinator_post_join_nanos = totals
            .coordinator_post_join_nanos
            .saturating_add(duration_nanos(coordinator_post_join));
        totals.worker_samples = totals.worker_samples.saturating_add(worker_samples);
        totals.worker_work_sum_nanos = totals.worker_work_sum_nanos.saturating_add(worker_work_sum);
        totals.worker_work_max_nanos = totals.worker_work_max_nanos.max(worker_work_max);
        totals.worker_critical_path_nanos = totals
            .worker_critical_path_nanos
            .saturating_add(worker_work_max);
        totals.worker_phase_span_nanos = totals
            .worker_phase_span_nanos
            .saturating_add(worker_phase_span_max);
        totals.coordinator_dispatch_join_nanos = totals
            .coordinator_dispatch_join_nanos
            .saturating_add(coordinator_wall.saturating_sub(worker_phase_span_max));
        totals.worker_barrier_wait_sum_nanos = totals
            .worker_barrier_wait_sum_nanos
            .saturating_add(barrier_wait_sum);
        totals.worker_barrier_wait_max_nanos =
            totals.worker_barrier_wait_max_nanos.max(barrier_wait_max);
        for (total, rows) in totals.worker_rows.iter_mut().zip(phase_worker_rows) {
            *total = total.saturating_add(rows);
        }
        for (total, nanos) in totals
            .worker_work_nanos
            .iter_mut()
            .zip(phase_worker_work_nanos)
        {
            *total = total.saturating_add(nanos);
        }
        for (total, calls) in totals
            .worker_ecdsa_recovery_calls
            .iter_mut()
            .zip(&phase_worker_ecdsa_recovery_calls)
        {
            *total = total.saturating_add(*calls);
        }
        for (total, repeats) in totals
            .worker_ecdsa_recovery_exact_repeats
            .iter_mut()
            .zip(&phase_worker_ecdsa_recovery_exact_repeats)
        {
            *total = total.saturating_add(*repeats);
        }
        for (total, nanos) in totals
            .worker_ecdsa_recovery_wall_nanos
            .iter_mut()
            .zip(&phase_worker_ecdsa_recovery_wall_nanos)
        {
            *total = total.saturating_add(*nanos);
        }
        totals.ecdsa_recovery_calls = totals
            .ecdsa_recovery_calls
            .saturating_add(phase_worker_ecdsa_recovery_calls.iter().sum());
        totals.ecdsa_recovery_exact_repeats = totals
            .ecdsa_recovery_exact_repeats
            .saturating_add(phase_worker_ecdsa_recovery_exact_repeats.iter().sum());
        totals.ecdsa_recovery_wall_nanos = totals
            .ecdsa_recovery_wall_nanos
            .saturating_add(phase_worker_ecdsa_recovery_wall_nanos.iter().sum());
        totals.touched_rows = totals.touched_rows.saturating_add(reply.rows.len() as u64);
        totals.touched_shards = totals.touched_shards.saturating_add(touched_shards as u64);
        totals.workers_with_work = totals
            .workers_with_work
            .saturating_add(workers_with_batches as u64);
        totals.shard_handle_clones = totals
            .shard_handle_clones
            .saturating_add(shard_handle_clones);
        if kind.is_continuation() {
            totals.continuation_rounds += 1;
        }
        let revision = next_revision(start_revision, !reply.changed.is_empty())?;
        Ok((reply, revision))
    }

    fn worker_batches<T>(
        &self,
        entries: Vec<(AccountId, T)>,
    ) -> Result<WorkerMutationBatches<T>, BatchError> {
        // Logical shards are a fixed 0..4096 address space. Building a
        // BTreeSet for duplicate detection and then a BTreeMap for the same
        // rows sorted every phase twice before workers saw them. Bucket once
        // by direct shard index; iterating the fixed slots below restores the
        // exact canonical shard order. HashSet iteration never participates
        // in output ordering.
        let mut seen = HashSet::with_capacity(entries.len());
        let mut buckets = (0..PERSISTENT_RADIX_SHARD_COUNT)
            .map(|_| None)
            .collect::<Vec<Option<Vec<(usize, AccountId, T)>>>>();
        for (position, (account_id, payload)) in entries.into_iter().enumerate() {
            if !seen.insert(account_id) {
                return Err(BatchError::DuplicateAccount(account_id));
            }
            buckets[logical_account_shard(account_id)]
                .get_or_insert_with(Vec::new)
                .push((position, account_id, payload));
        }
        let mut workers = empty_lanes(self.workers.worker_count());
        let mut touched = BTreeSet::new();
        for (shard, entries) in buckets.into_iter().enumerate() {
            let Some(entries) = entries else {
                continue;
            };
            touched.insert(shard);
            workers[self.plan.worker(shard)].push(ShardMutationBatch { shard, entries });
        }
        Ok((workers, touched))
    }

    fn reconcile_head(&self, expected: [u8; 32]) -> Result<(ReconcileHead, u64), BatchError> {
        if let Some(candidate) = self.candidate_top.as_ref()
            && candidate.root_hash() == expected
        {
            return Ok((
                ReconcileHead::Candidate,
                self.candidate_revision
                    .ok_or(BatchError::EntityRoundMissing)?,
            ));
        }
        if let Some(inbound) = self.inbound_top.as_ref()
            && inbound.root_hash() == expected
        {
            return Ok((
                ReconcileHead::Inbound,
                self.inbound_revision
                    .ok_or(BatchError::EntityRoundMissing)?,
            ));
        }
        if self.base_top.root_hash() == expected {
            return Ok((ReconcileHead::Base, self.base_revision));
        }
        Err(BatchError::EntityHeadRoot {
            actual: root_hex(expected),
            base: root_hex(self.base_top.root_hash()),
            candidate: root_hex(
                self.candidate_top
                    .as_ref()
                    .map_or(self.base_top.root_hash(), |top| top.root_hash()),
            ),
        })
    }

    fn next_phase(&mut self) -> Result<u64, BatchError> {
        self.phase = self
            .phase
            .checked_add(1)
            .ok_or(BatchError::CandidateAttemptOverflow)?;
        Ok(self.phase)
    }

    fn active_revision(&self) -> u64 {
        self.candidate_revision
            .or(self.inbound_revision)
            .unwrap_or(self.base_revision)
    }

    #[cfg(test)]
    fn active_overlay_work(&self) -> PersistentRadixOverlayWork {
        self.candidate_top
            .as_ref()
            .or(self.inbound_top.as_ref())
            .map_or(PersistentRadixOverlayWork::default(), |overlay| {
                overlay.work()
            })
    }

    #[cfg(test)]
    fn active_overlay_dirty_len(&self) -> usize {
        self.candidate_top
            .as_ref()
            .or(self.inbound_top.as_ref())
            .map_or(0, PersistentRadixShardOverlay::dirty_len)
    }

    #[cfg(test)]
    fn shard_snapshots(&mut self) -> Result<Vec<ResidentShardSnapshot>, BatchError> {
        let lanes = (0..self.workers.worker_count()).map(|_| vec![()]).collect();
        let replies = self.workers.run_lanes(lanes, |state, ()| {
            state
                .shards
                .iter()
                .map(|(index, resident)| ResidentShardSnapshot {
                    index: *index,
                    base: resident.base.descriptor(),
                    inbound: resident
                        .inbound
                        .as_ref()
                        .map(PersistentRadixShard::descriptor),
                    candidate: resident
                        .candidate
                        .as_ref()
                        .map(PersistentRadixShard::descriptor),
                })
                .collect::<Vec<_>>()
        })?;
        let mut snapshots = replies.into_iter().flatten().flatten().collect::<Vec<_>>();
        snapshots.sort_by_key(|snapshot| snapshot.index);
        Ok(snapshots)
    }

    #[cfg(test)]
    fn rollback_snapshot_sizes(&mut self) -> Result<Vec<usize>, BatchError> {
        let lanes = (0..self.workers.worker_count()).map(|_| vec![()]).collect();
        let replies = self.workers.run_lanes(lanes, |state, ()| {
            state
                .rollback
                .as_ref()
                .map_or(0, |rollback| rollback.shards.len())
        })?;
        Ok(replies.into_iter().flatten().collect())
    }

    #[cfg(test)]
    fn materialized_shard_count(&mut self) -> Result<usize, BatchError> {
        let lanes = (0..self.workers.worker_count()).map(|_| vec![()]).collect();
        let replies = self
            .workers
            .run_lanes(lanes, |state, ()| state.shards.len())?;
        Ok(replies.into_iter().flatten().sum())
    }
}

type WorkerMutationBatches<T> = (Vec<Vec<ShardMutationBatch<T>>>, BTreeSet<usize>);

#[derive(Clone, Copy)]
struct PhaseStart {
    revision: u64,
    checkpoint_ack: bool,
}

struct WorkerPhaseApply<'a, T> {
    mode: WorkerPhase,
    reconcile: &'a [usize],
    describe: &'a [usize],
    mutation_shards: &'a BTreeSet<usize>,
    batches: Vec<ShardMutationBatch<T>>,
    allow_change: bool,
}

fn run_worker_phase<V, T, R, F>(
    state: &mut ResidentWorkerState<V>,
    batch: WorkerMutationBatch<T>,
    apply: &F,
) -> Result<WorkerMutationReply<R>, BatchError>
where
    V: Clone,
    F: for<'a> Fn(AccountId, Option<&'a V>, T) -> Result<ResidentAccountAction<V, R>, BatchError>,
{
    let WorkerMutationBatch {
        phase,
        mode,
        reconcile,
        describe,
        shards,
        control,
        allow_change,
    } = batch;
    let checkpoint_ack = matches!(
        mode,
        WorkerPhase::Inbound {
            checkpoint_ack: true,
            ..
        }
    );
    let mutation_shards = shards
        .iter()
        .map(|batch| batch.shard)
        .collect::<BTreeSet<_>>();
    let checkpoint_shards = if checkpoint_ack {
        state
            .checkpoint_dirty
            .iter()
            .copied()
            .map(logical_account_shard)
            .collect::<BTreeSet<_>>()
    } else {
        BTreeSet::new()
    };
    let touched = reconcile
        .iter()
        .copied()
        .chain(mutation_shards.iter().copied())
        .chain(describe.iter().copied())
        .chain(checkpoint_shards)
        .collect::<BTreeSet<_>>();
    let ecdsa_recovery_before = xln_rscore_engine::ecdsa_recovery_profile_snapshot();
    let work_started = Instant::now();
    let snapshot = snapshot_worker_shards(state, phase, &touched, checkpoint_ack);
    let result = match snapshot {
        Ok(()) => apply_worker_phase(
            state,
            WorkerPhaseApply {
                mode,
                reconcile: &reconcile,
                describe: &describe,
                mutation_shards: &mutation_shards,
                batches: shards,
                allow_change,
            },
            apply,
        ),
        Err(error) => Err(error),
    };
    let work_wall = work_started.elapsed();
    let ecdsa_recovery = xln_rscore_engine::ecdsa_recovery_profile_snapshot()
        .saturating_delta(ecdsa_recovery_before);
    if result.is_err() {
        control.failed.store(true, Ordering::Release);
    }
    let barrier_started = Instant::now();
    control.barrier.wait();
    let barrier_wait = barrier_started.elapsed();
    let failed = control.failed.load(Ordering::Acquire);
    let finish_started = Instant::now();
    finish_worker_phase(state, phase, failed)?;
    if !failed && let Ok(reply) = &result {
        state.checkpoint_dirty.extend(reply.changed.iter().copied());
        state
            .checkpoint_dirty
            .extend(reply.envelope_changed.iter().copied());
        state
            .checkpoint_forced
            .extend(reply.envelope_changed.iter().copied());
    }
    let finish_wall = finish_started.elapsed();
    result.map(|mut reply| {
        reply.work_wall = work_wall;
        reply.barrier_wait = barrier_wait;
        reply.finish_wall = finish_wall;
        reply.ecdsa_recovery = ecdsa_recovery;
        reply
    })
}

fn apply_worker_phase<V, T, R, F>(
    state: &mut ResidentWorkerState<V>,
    work: WorkerPhaseApply<'_, T>,
    apply: &F,
) -> Result<WorkerMutationReply<R>, BatchError>
where
    V: Clone,
    F: for<'a> Fn(AccountId, Option<&'a V>, T) -> Result<ResidentAccountAction<V, R>, BatchError>,
{
    let WorkerPhaseApply {
        mode,
        reconcile,
        describe,
        mutation_shards,
        batches,
        allow_change,
    } = work;
    let mut shard_handle_clones = 0_u64;
    match mode {
        WorkerPhase::Inbound {
            head,
            checkpoint_ack,
        } => reconcile_worker_head(
            state,
            head,
            reconcile,
            mutation_shards,
            checkpoint_ack,
            &mut shard_handle_clones,
        )?,
        WorkerPhase::OutboundReset => prepare_worker_outbound(state, reconcile, mutation_shards)?,
        WorkerPhase::OutboundContinue(_) => {}
    }
    let mut reply = WorkerMutationReply {
        rows: Vec::new(),
        changed: Vec::new(),
        envelope_changed: Vec::new(),
        descriptors: Vec::new(),
        metrics: Vec::new(),
        work_wall: Duration::ZERO,
        barrier_wait: Duration::ZERO,
        finish_wall: Duration::ZERO,
        shard_handle_clones,
        ecdsa_recovery: xln_rscore_engine::EcdsaRecoveryProfileSnapshot::default(),
    };
    for batch in batches {
        mutate_shard(state, mode, batch, allow_change, apply, &mut reply)?;
    }
    for shard in describe {
        let resident = resident_shard_mut(state, *shard)?;
        reply
            .descriptors
            .push(phase_shard(resident, mode)?.descriptor());
    }
    Ok(reply)
}

fn reconcile_worker_head<V: Clone>(
    state: &mut ResidentWorkerState<V>,
    head: ReconcileHead,
    reconcile: &[usize],
    mutation_shards: &BTreeSet<usize>,
    checkpoint_ack: bool,
    shard_handle_clones: &mut u64,
) -> Result<(), BatchError> {
    let checkpoint_shards = if checkpoint_ack {
        state
            .checkpoint_dirty
            .iter()
            .copied()
            .map(logical_account_shard)
            .collect::<BTreeSet<_>>()
    } else {
        BTreeSet::new()
    };
    for shard in reconcile
        .iter()
        .copied()
        .chain(mutation_shards.iter().copied())
        .chain(checkpoint_shards.iter().copied())
        .collect::<BTreeSet<_>>()
    {
        let resident = resident_shard_mut(state, shard)?;
        match head {
            ReconcileHead::Base => {
                // Rollback names the already-resident base. Discard overlays
                // in place; only a shard mutated by this inbound phase needs
                // one shallow radix clone for its new overlay.
                resident.candidate = None;
                resident.inbound = if mutation_shards.contains(&shard) {
                    *shard_handle_clones += 1;
                    Some(resident.base.clone())
                } else {
                    None
                };
            }
            ReconcileHead::Candidate => {
                let promoted = resident
                    .candidate
                    .take()
                    .or_else(|| resident.inbound.take());
                if let Some(promoted) = promoted {
                    if mutation_shards.contains(&shard) {
                        *shard_handle_clones += 1;
                        resident.base = promoted.clone();
                        resident.inbound = Some(promoted);
                    } else {
                        resident.base = promoted;
                        resident.inbound = None;
                    }
                } else if mutation_shards.contains(&shard) {
                    *shard_handle_clones += 1;
                    resident.inbound = Some(resident.base.clone());
                } else {
                    resident.inbound = None;
                }
            }
            ReconcileHead::Inbound => {
                resident.candidate = None;
                if mutation_shards.contains(&shard) && resident.inbound.is_none() {
                    *shard_handle_clones += 1;
                    resident.inbound = Some(resident.base.clone());
                }
            }
        }
    }
    if checkpoint_ack {
        for shard in checkpoint_shards {
            let resident = resident_shard_mut(state, shard)?;
            *shard_handle_clones += 1;
            resident.checkpoint = resident.base.clone();
        }
        state.checkpoint_dirty.clear();
        state.checkpoint_forced.clear();
    }
    Ok(())
}

fn prepare_worker_outbound<V: Clone>(
    state: &mut ResidentWorkerState<V>,
    reconcile: &[usize],
    mutation_shards: &BTreeSet<usize>,
) -> Result<(), BatchError> {
    for shard in reconcile
        .iter()
        .copied()
        .chain(mutation_shards.iter().copied())
        .collect::<BTreeSet<_>>()
    {
        let resident = resident_shard_mut(state, shard)?;
        resident.candidate = None;
    }
    Ok(())
}

fn mutate_shard<V, T, R, F>(
    state: &mut ResidentWorkerState<V>,
    mode: WorkerPhase,
    batch: ShardMutationBatch<T>,
    allow_change: bool,
    apply: &F,
    reply: &mut WorkerMutationReply<R>,
) -> Result<(), BatchError>
where
    V: Clone,
    F: for<'a> Fn(AccountId, Option<&'a V>, T) -> Result<ResidentAccountAction<V, R>, BatchError>,
{
    let started = Instant::now();
    let items = batch.entries.len();
    let resident = resident_shard_mut(state, batch.shard)?;
    let mut changed_in_shard = 0;
    for (position, account_id, payload) in batch.entries {
        let current = phase_shard(resident, mode)?
            .get_with_digest(account_id.as_bytes())
            .map_err(|error| forest_error(account_id, error))?;
        let stored_digest = current.as_ref().map(|(_, digest)| *digest);
        let current = current.map(|(value, _)| value);
        match apply(account_id, current, payload)? {
            ResidentAccountAction::Keep(result) => {
                // A kept row must name an existing resident value; a missing
                // value with no Put is a protocol violation, never a default.
                let digest =
                    stored_digest.ok_or(BatchError::CandidateAccountNotFound(account_id))?;
                reply.rows.push((position, account_id, digest, result));
            }
            ResidentAccountAction::Put {
                value,
                value_digest,
                result,
            } => {
                if !allow_change {
                    return Err(BatchError::RevisionOverflow);
                }
                let same_digest = stored_digest == Some(value_digest);
                let updated = if same_digest {
                    phase_shard(resident, mode)?.replaced_value(
                        account_id.as_bytes().to_vec(),
                        value,
                        value_digest,
                    )
                } else {
                    phase_shard(resident, mode)?.updated(
                        account_id.as_bytes().to_vec(),
                        value,
                        value_digest,
                    )
                }
                .map_err(|error| forest_error(account_id, error))?;
                *phase_shard_mut(resident, mode)? = updated;
                if same_digest {
                    // Hanko and other authenticated envelope evidence are not
                    // part of the Account leaf, but exact recovery still needs
                    // the newest bytes. Force only the checkpoint row; the
                    // Patricia descriptor and revision remain unchanged.
                    reply.envelope_changed.push(account_id);
                } else {
                    changed_in_shard += 1;
                    reply.changed.push(account_id);
                }
                reply
                    .rows
                    .push((position, account_id, value_digest, result));
            }
            ResidentAccountAction::PutUnsealed { value, result } => {
                if !allow_change {
                    return Err(BatchError::RevisionOverflow);
                }
                let value_digest =
                    stored_digest.ok_or(BatchError::CandidateAccountNotFound(account_id))?;
                let updated = phase_shard(resident, mode)?
                    .replaced_value(account_id.as_bytes().to_vec(), value, value_digest)
                    .map_err(|error| forest_error(account_id, error))?;
                *phase_shard_mut(resident, mode)? = updated;
                changed_in_shard += 1;
                reply.changed.push(account_id);
                reply
                    .rows
                    .push((position, account_id, value_digest, result));
            }
        }
    }
    let work_elapsed = started.elapsed();
    let fold_started = Instant::now();
    reply.metrics.push(ShardPhaseMetric {
        shard: batch.shard,
        items,
        work_elapsed,
        fold_leaves: changed_in_shard,
        fold_elapsed: fold_started.elapsed(),
    });
    Ok(())
}

fn phase_shard<V>(
    resident: &ResidentLogicalShard<V>,
    mode: WorkerPhase,
) -> Result<&PersistentRadixShard<V>, BatchError> {
    match mode {
        WorkerPhase::Inbound { .. } => resident
            .inbound
            .as_ref()
            .ok_or(BatchError::EntityRoundMissing),
        WorkerPhase::OutboundReset | WorkerPhase::OutboundContinue(_) => Ok(resident
            .candidate
            .as_ref()
            .or(resident.inbound.as_ref())
            .unwrap_or(&resident.base)),
    }
}

fn phase_shard_mut<V>(
    resident: &mut ResidentLogicalShard<V>,
    mode: WorkerPhase,
) -> Result<&mut PersistentRadixShard<V>, BatchError>
where
    V: Clone,
{
    match mode {
        WorkerPhase::Inbound { .. } => resident
            .inbound
            .as_mut()
            .ok_or(BatchError::EntityRoundMissing),
        WorkerPhase::OutboundReset | WorkerPhase::OutboundContinue(_) => {
            if resident.candidate.is_none() {
                resident.candidate =
                    Some(resident.inbound.as_ref().unwrap_or(&resident.base).clone());
            }
            resident
                .candidate
                .as_mut()
                .ok_or(BatchError::EntityRoundMissing)
        }
    }
}

fn read_worker_batch<V, T, R, F>(
    state: &mut ResidentWorkerState<V>,
    batch: ShardMutationBatch<T>,
    read: &F,
) -> Result<Vec<(usize, AccountId, R)>, BatchError>
where
    V: Clone,
    F: Fn(AccountId, &V, Option<&V>, T) -> Result<R, BatchError>,
{
    let resident = match state.shards.get(&batch.shard) {
        Some(resident) => resident,
        None => {
            let account_id = batch
                .entries
                .first()
                .map(|(_, account_id, _)| *account_id)
                .ok_or(BatchError::ResidentShardMissing { shard: batch.shard })?;
            return Err(BatchError::CandidateAccountNotFound(account_id));
        }
    };
    let current_shard = resident
        .candidate
        .as_ref()
        .or(resident.inbound.as_ref())
        .unwrap_or(&resident.base);
    let mut rows = Vec::with_capacity(batch.entries.len());
    for (position, account_id, payload) in batch.entries {
        let current = current_shard
            .get(account_id.as_bytes())
            .map_err(|error| forest_error(account_id, error))?
            .ok_or(BatchError::CandidateAccountNotFound(account_id))?;
        let base = resident
            .base
            .get(account_id.as_bytes())
            .map_err(|error| forest_error(account_id, error))?;
        rows.push((
            position,
            account_id,
            read(account_id, current, base, payload)?,
        ));
    }
    Ok(rows)
}

fn read_head_worker_batch<V, T, R, F>(
    state: &mut ResidentWorkerState<V>,
    batch: ShardMutationBatch<T>,
    head: Option<ReconcileHead>,
    read: &F,
) -> Result<Vec<(usize, AccountId, R)>, BatchError>
where
    V: Clone,
    F: Fn(AccountId, &V, T) -> Result<R, BatchError>,
{
    let resident = match state.shards.get(&batch.shard) {
        Some(resident) => resident,
        None => {
            let account_id = batch
                .entries
                .first()
                .map(|(_, account_id, _)| *account_id)
                .ok_or(BatchError::ResidentShardMissing { shard: batch.shard })?;
            return Err(BatchError::CandidateAccountNotFound(account_id));
        }
    };
    let shard = match head {
        Some(ReconcileHead::Base) => &resident.base,
        Some(ReconcileHead::Inbound) => resident.inbound.as_ref().unwrap_or(&resident.base),
        Some(ReconcileHead::Candidate) | None => active_resident_shard(resident),
    };
    let mut rows = Vec::with_capacity(batch.entries.len());
    for (position, account_id, payload) in batch.entries {
        let current = shard
            .get(account_id.as_bytes())
            .map_err(|error| forest_error(account_id, error))?
            .ok_or(BatchError::CandidateAccountNotFound(account_id))?;
        rows.push((position, account_id, read(account_id, current, payload)?));
    }
    Ok(rows)
}

fn prepare_worker_checkpoint<V, R, F>(
    state: &ResidentWorkerState<V>,
    read: &F,
) -> Result<Vec<(AccountId, R)>, BatchError>
where
    V: Clone,
    F: Fn(AccountId, &V, Option<&V>) -> Result<R, BatchError>,
{
    let mut rows = Vec::new();
    for account_id in &state.checkpoint_dirty {
        let shard = logical_account_shard(*account_id);
        let resident = state
            .shards
            .get(&shard)
            .ok_or(BatchError::ResidentShardMissing { shard })?;
        let current = active_resident_shard(resident)
            .get_with_digest(account_id.as_bytes())
            .map_err(|error| forest_error(*account_id, error))?;
        let previous = resident
            .checkpoint
            .get_with_digest(account_id.as_bytes())
            .map_err(|error| forest_error(*account_id, error))?;
        match (current, previous) {
            (None, None) => continue,
            (None, Some(_)) => {
                return Err(BatchError::ResidentCheckpointAccountRemoved(*account_id));
            }
            (Some(current), previous) => {
                if !state.checkpoint_forced.contains(account_id)
                    && previous.is_some_and(|(_, digest)| digest == current.1)
                {
                    continue;
                }
                rows.push((
                    *account_id,
                    read(*account_id, current.0, previous.map(|row| row.0))?,
                ));
            }
        }
    }
    Ok(rows)
}

fn active_resident_shard<V>(resident: &ResidentLogicalShard<V>) -> &PersistentRadixShard<V> {
    resident
        .candidate
        .as_ref()
        .or(resident.inbound.as_ref())
        .unwrap_or(&resident.base)
}

fn snapshot_worker_shards<V: Clone>(
    state: &mut ResidentWorkerState<V>,
    phase: u64,
    touched: &BTreeSet<usize>,
    checkpoint_ack: bool,
) -> Result<(), BatchError> {
    state.rollback = Some(ResidentWorkerRollback {
        phase,
        shards: BTreeMap::new(),
        checkpoint_tracking: checkpoint_ack.then(|| {
            (
                state.checkpoint_dirty.clone(),
                state.checkpoint_forced.clone(),
            )
        }),
    });
    for shard in touched {
        let resident = state.shards.get(shard).cloned();
        let rollback = state
            .rollback
            .as_mut()
            .ok_or(BatchError::ResidentRollbackMissing { phase })?;
        rollback.shards.insert(*shard, resident);
    }
    Ok(())
}

fn finish_worker_phase<V>(
    state: &mut ResidentWorkerState<V>,
    phase: u64,
    rollback: bool,
) -> Result<(), BatchError> {
    let rollback_state = state
        .rollback
        .take()
        .ok_or(BatchError::ResidentRollbackMissing { phase })?;
    if rollback_state.phase != phase {
        let actual = rollback_state.phase;
        state.rollback = Some(rollback_state);
        return Err(BatchError::ResidentRollbackPhase {
            actual,
            expected: phase,
        });
    }
    if rollback {
        for (shard, resident) in rollback_state.shards {
            match resident {
                Some(resident) => {
                    state.shards.insert(shard, resident);
                }
                None => {
                    state.shards.remove(&shard);
                }
            }
        }
        if let Some((checkpoint_dirty, checkpoint_forced)) = rollback_state.checkpoint_tracking {
            state.checkpoint_dirty = checkpoint_dirty;
            state.checkpoint_forced = checkpoint_forced;
        }
    }
    Ok(())
}

fn collect_worker_replies<R>(
    replies: Vec<Vec<Result<WorkerMutationReply<R>, BatchError>>>,
) -> Result<WorkerMutationReply<R>, BatchError> {
    let mut combined = WorkerMutationReply {
        rows: Vec::new(),
        changed: Vec::new(),
        envelope_changed: Vec::new(),
        descriptors: Vec::new(),
        metrics: Vec::new(),
        work_wall: Duration::ZERO,
        barrier_wait: Duration::ZERO,
        finish_wall: Duration::ZERO,
        shard_handle_clones: 0,
        ecdsa_recovery: xln_rscore_engine::EcdsaRecoveryProfileSnapshot::default(),
    };
    let mut first_error = None;
    for mut lane in replies {
        if lane.is_empty() {
            continue;
        }
        if lane.len() != 1 {
            first_error.get_or_insert(BatchError::ResidentWorkerResultCount {
                actual: lane.len(),
                expected: 1,
            });
            continue;
        }
        let Some(reply) = lane.pop() else {
            first_error.get_or_insert(BatchError::ResidentWorkerReplyMissing);
            continue;
        };
        match reply {
            Ok(reply) => {
                combined.rows.extend(reply.rows);
                combined.changed.extend(reply.changed);
                combined.envelope_changed.extend(reply.envelope_changed);
                combined.descriptors.extend(reply.descriptors);
                combined.metrics.extend(reply.metrics);
            }
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    if let Some(error) = first_error {
        return Err(error);
    }
    combined.rows = order_positioned_rows(
        combined
            .rows
            .into_iter()
            .map(|(position, account_id, digest, row)| (position, (account_id, digest, row)))
            .collect(),
    )?
    .into_iter()
    .map(|(position, (account_id, digest, row))| (position, account_id, digest, row))
    .collect();
    combined.changed.sort_unstable();
    combined.envelope_changed.sort_unstable();
    combined
        .descriptors
        .sort_by_key(|descriptor| descriptor.index());
    Ok(combined)
}

fn order_positioned_rows<P>(rows: Vec<(usize, P)>) -> Result<Vec<(usize, P)>, BatchError> {
    let row_count = rows.len();
    let mut slots = (0..row_count).map(|_| None).collect::<Vec<_>>();
    for (position, row) in rows {
        let slot = slots
            .get_mut(position)
            .ok_or(BatchError::ResidentResultPosition {
                position,
                count: row_count,
            })?;
        if slot.replace((position, row)).is_some() {
            return Err(BatchError::ResidentResultPositionDuplicate { position });
        }
    }
    slots
        .into_iter()
        .enumerate()
        .map(|(position, row)| {
            row.ok_or(BatchError::ResidentResultPosition {
                position,
                count: row_count,
            })
        })
        .collect()
}

fn restore_positioned_rows<R>(
    rows: Vec<(usize, AccountId, R)>,
) -> Result<Vec<(AccountId, R)>, BatchError> {
    Ok(order_positioned_rows(
        rows.into_iter()
            .map(|(position, account_id, row)| (position, (account_id, row)))
            .collect(),
    )?
    .into_iter()
    .map(|(_, (account_id, row))| (account_id, row))
    .collect())
}

fn next_revision(revision: u64, changed: bool) -> Result<u64, BatchError> {
    if !changed {
        return Ok(revision);
    }
    revision.checked_add(1).ok_or(BatchError::RevisionOverflow)
}

fn resident_shard_mut<V: Clone>(
    state: &mut ResidentWorkerState<V>,
    shard: usize,
) -> Result<&mut ResidentLogicalShard<V>, BatchError> {
    match state.shards.entry(shard) {
        std::collections::btree_map::Entry::Occupied(entry) => Ok(entry.into_mut()),
        std::collections::btree_map::Entry::Vacant(entry) => {
            let empty = PersistentRadixShard::empty(shard)
                .map_err(|error| forest_error(zero_account(), error))?;
            Ok(entry.insert(ResidentLogicalShard {
                base: empty.clone(),
                inbound: None,
                candidate: None,
                checkpoint: empty,
            }))
        }
    }
}

fn empty_lanes<T>(worker_count: usize) -> Vec<Vec<T>> {
    (0..worker_count).map(|_| Vec::new()).collect()
}

fn forest_error(account_id: AccountId, error: PersistentRadixMapError) -> BatchError {
    BatchError::AccountsTree {
        account_id,
        detail: error.to_string(),
    }
}

fn zero_account() -> AccountId {
    AccountId::from_bytes([0; 32])
}

fn root_hex(root: [u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(64);
    for byte in root {
        encoded.push(HEX[usize::from(byte >> 4)] as char);
        encoded.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    encoded
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};

    use xln_rscore_protocol::{PersistentRadixMap, PersistentRadixOverlayWork};

    use super::{
        AccountPhaseKind, OutboundContinuationKind, ResidentAccountAction, ResidentAccountForest,
    };
    use crate::{AccountId, BatchError};

    fn account(shard: usize, suffix: u8) -> AccountId {
        let mut bytes = [0_u8; 32];
        bytes[0] = (shard >> 4) as u8;
        bytes[1] = ((shard & 0x0f) as u8) << 4;
        bytes[31] = suffix;
        AccountId::from_bytes(bytes)
    }

    fn digest(value: u64) -> [u8; 32] {
        let mut digest = [0_u8; 32];
        digest[24..].copy_from_slice(&value.to_be_bytes());
        digest
    }

    fn seeds(shards: &[usize]) -> Vec<(AccountId, u64, [u8; 32])> {
        shards
            .iter()
            .map(|shard| {
                (
                    account(*shard, 0),
                    *shard as u64 + 10,
                    digest(*shard as u64 + 10),
                )
            })
            .collect()
    }

    #[test]
    fn dynamic_entity_stage_restores_input_order_after_out_of_order_completion() {
        let mut forest = ResidentAccountForest::<u64>::restore(2, 0, Vec::new()).expect("forest");
        let gate = Arc::new(Barrier::new(2));
        let second_finished = Arc::new(AtomicBool::new(false));
        let completion = Arc::new(AtomicUsize::new(0));

        let rows = forest
            .map_entity_stage_ordered(vec![0_usize, 1], {
                let gate = Arc::clone(&gate);
                let second_finished = Arc::clone(&second_finished);
                let completion = Arc::clone(&completion);
                move |position| {
                    gate.wait();
                    let completed_at = if position == 1 {
                        let completed_at = completion.fetch_add(1, Ordering::AcqRel);
                        second_finished.store(true, Ordering::Release);
                        completed_at
                    } else {
                        while !second_finished.load(Ordering::Acquire) {
                            std::thread::yield_now();
                        }
                        completion.fetch_add(1, Ordering::AcqRel)
                    };
                    (position, completed_at)
                }
            })
            .expect("dynamic stage");

        assert_eq!(rows, vec![(0, 1), (1, 0)]);
        assert_eq!(forest.entity_stage_invocations, 1);
        assert_eq!(forest.entity_worker_items.iter().sum::<u64>(), 2);
        assert_eq!(
            forest
                .entity_worker_items
                .iter()
                .filter(|items| **items > 0)
                .count(),
            2
        );
    }

    #[test]
    fn dynamic_entity_stage_uses_every_available_worker() {
        let mut forest = ResidentAccountForest::<u64>::restore(4, 0, Vec::new()).expect("forest");
        let gate = Arc::new(Barrier::new(4));

        let rows = forest
            .map_entity_stage_ordered((0_usize..4).collect(), {
                let gate = Arc::clone(&gate);
                move |position| {
                    gate.wait();
                    (position, format!("{:?}", std::thread::current().id()))
                }
            })
            .expect("dynamic stage");

        assert_eq!(
            rows.iter()
                .map(|(position, _)| *position)
                .collect::<Vec<_>>(),
            vec![0, 1, 2, 3]
        );
        assert_eq!(
            rows.iter()
                .map(|(_, thread)| thread)
                .collect::<HashSet<_>>()
                .len(),
            4
        );
        assert_eq!(forest.entity_worker_items, vec![1, 1, 1, 1]);
        assert_eq!(forest.entity_stage_invocations, 1);
        assert!(forest.entity_worker_nanos.iter().all(|nanos| *nanos > 0));
    }

    fn put(
        _account_id: AccountId,
        _current: Option<&u64>,
        value: u64,
    ) -> Result<ResidentAccountAction<u64, u64>, BatchError> {
        Ok(ResidentAccountAction::Put {
            value,
            value_digest: digest(value),
            result: value,
        })
    }

    fn serial_map(seeds: &[(AccountId, u64, [u8; 32])]) -> PersistentRadixMap<u64> {
        let mut map = PersistentRadixMap::empty();
        for (account_id, value, value_digest) in seeds {
            map = map
                .updated(account_id.as_bytes().to_vec(), *value, *value_digest)
                .expect("serial seed");
        }
        map
    }

    struct CloneProbe {
        value: u64,
        clones: Arc<AtomicUsize>,
    }

    impl Clone for CloneProbe {
        fn clone(&self) -> Self {
            self.clones.fetch_add(1, Ordering::Relaxed);
            Self {
                value: self.value,
                clones: Arc::clone(&self.clones),
            }
        }
    }

    #[test]
    fn kept_account_does_not_clone_the_resident_value() {
        let account_id = account(0x123, 0);
        let clones = Arc::new(AtomicUsize::new(0));
        let mut forest = ResidentAccountForest::restore(
            2,
            7,
            vec![(
                account_id,
                CloneProbe {
                    value: 10,
                    clones: Arc::clone(&clones),
                },
                digest(10),
            )],
        )
        .expect("restore");
        let root = forest.accounts_root();
        let before = clones.load(Ordering::Relaxed);

        forest
            .apply_inbound(root, vec![(account_id, ())], |_account_id, current, ()| {
                assert_eq!(current.map(|value| value.value), Some(10));
                Ok::<_, BatchError>(ResidentAccountAction::<CloneProbe, ()>::Keep(()))
            })
            .expect("keep");

        assert_eq!(clones.load(Ordering::Relaxed), before);
    }

    #[test]
    fn empty_restore_materializes_no_worker_shards_and_keeps_canonical_root() {
        let serial = PersistentRadixMap::<u64>::empty();
        let mut forest = ResidentAccountForest::<u64>::restore(4, 7, Vec::new()).expect("restore");

        assert_eq!(forest.materialized_shard_count().expect("count"), 0);
        assert_eq!(forest.len(), 0);
        assert_eq!(forest.accounts_root(), serial.root_hash());
        assert_eq!(forest.revision(), 7);
    }

    #[test]
    fn restore_materializes_only_seeded_shards_and_keeps_serial_root() {
        let initial = vec![
            (account(0x123, 0), 10, digest(10)),
            (account(0x123, 1), 11, digest(11)),
            (account(0x456, 0), 12, digest(12)),
        ];
        let serial = serial_map(&initial);
        let mut forest = ResidentAccountForest::restore(4, 7, initial).expect("restore");

        assert_eq!(forest.materialized_shard_count().expect("count"), 2);
        assert_eq!(forest.len(), 3);
        assert_eq!(forest.accounts_root(), serial.root_hash());
    }

    #[test]
    fn selected_head_reads_do_not_observe_or_promote_a_newer_candidate() {
        for workers in [1, 4] {
            let id = account(0x123, 0);
            let mut forest = ResidentAccountForest::restore(workers, 7, vec![(id, 10, digest(10))])
                .expect("restore");
            let base = forest.accounts_root();
            let inbound = forest
                .apply_inbound(base, vec![(id, 20)], put)
                .expect("inbound");
            let candidate = forest
                .apply_outbound(vec![(id, 30)], put)
                .expect("candidate");
            for (root, expected) in [
                (base, 10),
                (inbound.accounts_root, 20),
                (candidate.accounts_root, 30),
            ] {
                let rows = forest
                    .read_selected(root, vec![(id, ())], |_, value, ()| Ok(*value))
                    .expect("selected read");
                assert_eq!(rows, vec![(id, expected)]);
            }
            assert_eq!(
                forest
                    .read_head(vec![(id, ())], |_, value, ()| Ok(*value))
                    .expect("head"),
                vec![(id, 30)]
            );
            assert_eq!(forest.accounts_root(), candidate.accounts_root);
        }
    }

    #[test]
    fn failed_first_touch_removes_lazily_materialized_shards_atomically() {
        let mut forest = ResidentAccountForest::<u64>::restore(2, 7, Vec::new()).expect("restore");
        let root = forest.accounts_root();
        let fail = account(1, 0);

        let error = forest
            .apply_inbound(
                root,
                vec![(account(0, 0), 10), (fail, 11)],
                move |account_id, current, value| {
                    if account_id == fail {
                        return Err(BatchError::EmptyBatch);
                    }
                    put(account_id, current, value)
                },
            )
            .expect_err("cross-worker failure");

        assert_eq!(error, BatchError::EmptyBatch);
        assert_eq!(forest.accounts_root(), root);
        assert_eq!(forest.revision(), 7);
        assert_eq!(forest.materialized_shard_count().expect("count"), 0);
        assert!(forest.shard_snapshots().expect("snapshots").is_empty());
        assert!(
            forest
                .rollback_snapshot_sizes()
                .expect("rollback cleared")
                .iter()
                .all(|size| *size == 0)
        );
    }

    #[test]
    fn first_touch_checkpoint_and_ack_keep_exact_root_and_baseline() {
        let account_id = account(0x123, 0);
        let continued_account_id = account(0x456, 0);
        let mut forest = ResidentAccountForest::<u64>::restore(2, 5, Vec::new()).expect("restore");
        let empty_root = forest.accounts_root();
        forest
            .apply_inbound(
                empty_root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| Ok(ResidentAccountAction::Keep(())),
            )
            .expect("open round");
        forest
            .apply_outbound(vec![(account_id, 50)], put)
            .expect("create account");
        let candidate = forest
            .apply_outbound_continue(
                OutboundContinuationKind::FailedHtlcFollowup,
                vec![(continued_account_id, 60)],
                put,
            )
            .expect("continue into absent shard");
        let serial = serial_map(&[
            (account_id, 50, digest(50)),
            (continued_account_id, 60, digest(60)),
        ]);
        assert_eq!(candidate.accounts_root, serial.root_hash());
        assert_eq!(forest.materialized_shard_count().expect("count"), 2);

        let pending = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("checkpoint");
        assert_eq!(
            pending.rows,
            vec![(account_id, (50, None)), (continued_account_id, (60, None)),]
        );
        forest
            .apply_inbound(
                candidate.accounts_root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| Ok(ResidentAccountAction::Keep(())),
            )
            .expect("ack checkpoint");
        let next = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("next checkpoint");
        assert!(next.rows.is_empty());
        assert_eq!(next.base_revision, pending.revision);
        assert_eq!(next.accounts_root, candidate.accounts_root);
    }

    #[test]
    fn absent_read_reports_account_not_found_without_materializing_shard() {
        let account_id = account(0xabc, 0);
        let mut forest = ResidentAccountForest::<u64>::restore(2, 1, Vec::new()).expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(
                root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| Ok(ResidentAccountAction::Keep(())),
            )
            .expect("open round");

        let error = forest
            .read_outbound(vec![(account_id, ())], |_account_id, current, _base, ()| {
                Ok::<_, BatchError>(*current)
            })
            .expect_err("missing account");
        assert_eq!(error, BatchError::CandidateAccountNotFound(account_id));
        assert_eq!(forest.materialized_shard_count().expect("count"), 0);
    }

    #[test]
    fn next_inbound_accepts_the_parent_named_candidate() {
        let seeds = seeds(&[0x123]);
        let mut forest = ResidentAccountForest::restore(2, 7, seeds).expect("restore");
        let base = forest.accounts_root();
        forest
            .apply_inbound(base, vec![(account(0x123, 0), 20)], put)
            .expect("inbound");
        let candidate = forest
            .apply_outbound(vec![(account(0x123, 0), 30)], put)
            .expect("outbound");
        let accepted = forest
            .apply_inbound(
                candidate.accounts_root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| {
                    Ok::<_, BatchError>(ResidentAccountAction::<u64, ()>::Keep(()))
                },
            )
            .expect("accept candidate");
        let probe = forest
            .apply_outbound(vec![(account(0x123, 0), ())], |_account_id, current, ()| {
                let value = *current.ok_or(BatchError::EmptyBatch)?;
                Ok(ResidentAccountAction::Keep(value))
            })
            .expect("probe accepted base");
        assert!(accepted.rows.is_empty());
        assert_eq!(accepted.accounts_root, candidate.accounts_root);
        assert_eq!(probe.rows, vec![(account(0x123, 0), digest(30), 30)]);
    }

    #[test]
    fn next_inbound_rolls_an_unselected_candidate_back_to_base() {
        let seeds = seeds(&[0x123]);
        let mut forest = ResidentAccountForest::restore(2, 7, seeds).expect("restore");
        let base = forest.accounts_root();
        forest
            .apply_inbound(base, vec![(account(0x123, 0), 20)], put)
            .expect("inbound");
        forest
            .apply_outbound(vec![(account(0x123, 0), 30)], put)
            .expect("outbound");
        let rolled_back = forest
            .apply_inbound(
                base,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| {
                    Ok::<_, BatchError>(ResidentAccountAction::<u64, ()>::Keep(()))
                },
            )
            .expect("rollback candidate");
        let probe = forest
            .apply_outbound(vec![(account(0x123, 0), ())], |_account_id, current, ()| {
                let value = *current.ok_or(BatchError::EmptyBatch)?;
                Ok(ResidentAccountAction::Keep(value))
            })
            .expect("probe rolled back base");
        assert!(rolled_back.rows.is_empty());
        assert_eq!(rolled_back.accounts_root, base);
        assert_eq!(rolled_back.revision, 7);
        assert_eq!(
            probe.rows,
            vec![(account(0x123, 0), digest(0x123 + 10), 0x123 + 10)]
        );
    }

    #[test]
    fn unknown_parent_root_is_fatal_and_changes_nothing() {
        let seeds = seeds(&[0, 1, 2, 3]);
        let mut forest = ResidentAccountForest::restore(4, 9, seeds).expect("restore");
        let root = forest.accounts_root();
        let revision = forest.revision();
        let before = forest.shard_snapshots().expect("before");
        let error = forest
            .apply_inbound([0x55; 32], vec![(account(0, 0), 99)], put)
            .expect_err("unknown root");
        assert!(matches!(error, BatchError::EntityHeadRoot { .. }));
        assert_eq!(forest.accounts_root(), root);
        assert_eq!(forest.revision(), revision);
        assert_eq!(forest.shard_snapshots().expect("after"), before);
        assert!(
            forest
                .rollback_snapshot_sizes()
                .expect("rollback cleared")
                .iter()
                .all(|size| *size == 0)
        );
    }

    #[test]
    fn cross_worker_error_rolls_every_shard_and_top_back_atomically() {
        let seeds = seeds(&[0, 1, 2, 3]);
        let mut forest = ResidentAccountForest::restore(2, 11, seeds).expect("restore");
        let root = forest.accounts_root();
        let revision = forest.revision();
        let before = forest.shard_snapshots().expect("before");
        let fail = account(1, 0);
        let error = forest
            .apply_inbound(
                root,
                vec![(account(0, 0), 100), (fail, 101)],
                move |account_id, _current, value| {
                    if account_id == fail {
                        return Err(BatchError::EmptyBatch);
                    }
                    put(account_id, None, value)
                },
            )
            .expect_err("worker error");
        assert_eq!(error, BatchError::EmptyBatch);
        assert_eq!(forest.accounts_root(), root);
        assert_eq!(forest.revision(), revision);
        assert_eq!(forest.shard_snapshots().expect("after"), before);
        assert!(
            forest
                .rollback_snapshot_sizes()
                .expect("error snapshots cleared")
                .iter()
                .all(|size| *size == 0)
        );
    }

    #[test]
    fn outbound_retry_always_restarts_from_inbound_snapshot() {
        let seeds = seeds(&[0x456]);
        let mut forest = ResidentAccountForest::restore(2, 3, seeds).expect("restore");
        let base = forest.accounts_root();
        forest
            .apply_inbound(base, vec![(account(0x456, 0), 20)], put)
            .expect("inbound");
        let propose = |account_id, current: Option<&u64>, increment| {
            let value = *current.ok_or(BatchError::EmptyBatch)? + increment;
            put(account_id, current, value)
        };
        let first = forest
            .apply_outbound(vec![(account(0x456, 0), 1)], propose)
            .expect("first outbound");
        let second = forest
            .apply_outbound(vec![(account(0x456, 0), 1)], propose)
            .expect("retry outbound");
        assert_eq!(first.rows, vec![(account(0x456, 0), digest(21), 21)]);
        assert_eq!(second.rows, first.rows);
        assert_eq!(second.accounts_root, first.accounts_root);
        assert_eq!(second.revision, first.revision);
        assert!(
            forest
                .rollback_snapshot_sizes()
                .expect("success snapshots cleared")
                .iter()
                .all(|size| *size == 0)
        );
    }

    #[test]
    fn empty_inbound_without_prior_round_dispatches_no_worker_work() {
        let seeds = seeds(&[0x123]);
        let mut forest = ResidentAccountForest::restore(4, 1, seeds).expect("restore");
        let root = forest.accounts_root();
        let result = forest
            .apply_inbound(
                root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| {
                    Ok::<_, BatchError>(ResidentAccountAction::<u64, ()>::Keep(()))
                },
            )
            .expect("empty inbound");
        assert_eq!(result.accounts_root, root);
        assert!(result.rows.is_empty());
        assert!(
            forest
                .metrics()
                .iter()
                .all(|metric| metric.work_batches == 0)
        );
    }

    #[test]
    fn resident_work_updates_only_operator_metrics_for_touched_shard() {
        let seeds = seeds(&[0x123, 0x456]);
        let mut forest = ResidentAccountForest::restore(2, 1, seeds).expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(root, vec![(account(0x123, 0), 99)], put)
            .expect("inbound");
        let metrics = forest.metrics();
        assert_eq!(metrics[0x123].work_batches, 1);
        assert_eq!(metrics[0x123].work_items, 1);
        assert_eq!(metrics[0x123].fold_batches, 1);
        assert_eq!(metrics[0x456].work_batches, 0);
    }

    #[test]
    fn phase_metrics_count_invocations_rows_shards_clones_and_reads() {
        let seeds = seeds(&[0x123, 0x456]);
        let mut forest = ResidentAccountForest::restore(2, 1, seeds).expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(root, vec![(account(0x123, 0), 99)], put)
            .expect("inbound");
        forest
            .apply_outbound(vec![(account(0x123, 0), 30)], put)
            .expect("outbound");
        forest
            .apply_outbound_continue(
                OutboundContinuationKind::FailedHtlcFollowup,
                vec![(account(0x456, 0), 55)],
                put,
            )
            .expect("outbound continue");
        forest
            .read_outbound(
                vec![(account(0x123, 0), ())],
                |_account_id, value, _base, ()| Ok::<_, BatchError>(*value),
            )
            .expect("read outbound");
        forest
            .apply_outbound(vec![(account(0x123, 0), 31)], put)
            .expect("outbound fallback");
        let metrics = forest.phase_metrics();
        let inbound = &metrics[0];
        let outbound_reset = &metrics[1];
        let outbound_followup = &metrics[2];
        let outbound_settlement = &metrics[3];
        assert_eq!(inbound.invocations, 1);
        assert_eq!(inbound.touched_rows, 1);
        assert_eq!(inbound.touched_shards, 1);
        assert_eq!(inbound.workers_with_work, 1);
        assert_eq!(inbound.worker_samples, 1);
        assert_eq!(inbound.worker_rows.len(), 2);
        assert_eq!(
            inbound.worker_rows.iter().sum::<u64>(),
            inbound.touched_rows
        );
        assert_eq!(inbound.worker_work_nanos.len(), 2);
        assert_eq!(
            inbound.worker_work_nanos.iter().sum::<u64>(),
            inbound.worker_work_sum_nanos,
        );
        assert_eq!(inbound.worker_ecdsa_recovery_calls.len(), 2);
        assert_eq!(
            inbound.worker_ecdsa_recovery_calls.iter().sum::<u64>(),
            inbound.ecdsa_recovery_calls,
        );
        assert_eq!(
            inbound
                .worker_ecdsa_recovery_exact_repeats
                .iter()
                .sum::<u64>(),
            inbound.ecdsa_recovery_exact_repeats,
        );
        assert_eq!(
            inbound.worker_ecdsa_recovery_wall_nanos.iter().sum::<u64>(),
            inbound.ecdsa_recovery_wall_nanos,
        );
        assert!(inbound.worker_phase_span_nanos >= inbound.worker_critical_path_nanos);
        assert!(inbound.coordinator_wall_nanos >= inbound.worker_phase_span_nanos);
        assert_eq!(
            inbound.coordinator_wall_nanos,
            inbound
                .coordinator_pre_dispatch_nanos
                .saturating_add(inbound.run_lanes_wall_nanos)
                .saturating_add(inbound.coordinator_post_join_nanos),
        );
        assert_eq!(
            inbound.coordinator_dispatch_join_nanos,
            inbound
                .coordinator_wall_nanos
                .saturating_sub(inbound.worker_phase_span_nanos),
        );
        // The base stays resident; one shallow radix-handle clone seeds the
        // inbound overlay for the touched shard.
        assert_eq!(inbound.shard_handle_clones, 1);
        assert_eq!(outbound_reset.invocations, 2);
        assert_eq!(outbound_reset.restart_rounds, 1);
        assert_eq!(outbound_reset.touched_rows, 2);
        assert_eq!(outbound_followup.invocations, 1);
        assert_eq!(outbound_followup.continuation_rounds, 1);
        assert_eq!(outbound_settlement.invocations, 0);
        assert_eq!(outbound_settlement.continuation_rounds, 0);
        assert_eq!(outbound_followup.candidate_base_reads, 1);
        assert_eq!(outbound_followup.worker_samples, 1);
    }

    #[test]
    fn one_account_phase_folds_one_descriptor_and_three_top_ancestors() {
        let initial = seeds(&[0x123]);
        let mut serial = serial_map(&initial);
        let mut forest = ResidentAccountForest::restore(4, 1, initial).expect("restore");
        let root = forest.accounts_root();
        let inbound = forest
            .apply_inbound(root, vec![(account(0x123, 0), 20)], put)
            .expect("inbound");
        serial = serial
            .updated(account(0x123, 0).as_bytes().to_vec(), 20, digest(20))
            .expect("serial inbound");
        assert_eq!(inbound.accounts_root, serial.root_hash());
        assert_eq!(forest.active_overlay_dirty_len(), 1);
        assert_eq!(
            forest.active_overlay_work(),
            PersistentRadixOverlayWork {
                dirty_descriptors: 1,
                second_level_folds: 1,
                first_level_folds: 1,
                root_folds: 1,
            }
        );

        let outbound = forest
            .apply_outbound(vec![(account(0x123, 0), 30)], put)
            .expect("outbound");
        serial = serial
            .updated(account(0x123, 0).as_bytes().to_vec(), 30, digest(30))
            .expect("serial outbound");
        assert_eq!(outbound.accounts_root, serial.root_hash());
        assert_eq!(forest.active_overlay_dirty_len(), 1);
        assert_eq!(
            forest.active_overlay_work(),
            PersistentRadixOverlayWork {
                dirty_descriptors: 1,
                second_level_folds: 1,
                first_level_folds: 1,
                root_folds: 1,
            }
        );
    }

    #[test]
    fn unsealed_inbound_defers_all_shard_and_top_commitment_until_outbound() {
        let initial = seeds(&[0x123]);
        let mut serial = serial_map(&initial);
        let mut forest = ResidentAccountForest::restore(4, 1, initial).expect("restore");
        let root = forest.accounts_root();
        let inbound = forest
            .apply_inbound_unsealed(root, vec![(account(0x123, 0), 20)], put)
            .expect("unsealed inbound");
        assert_eq!(inbound.rows, vec![(account(0x123, 0), digest(20), 20)]);
        assert_eq!(forest.active_overlay_dirty_len(), 0);
        let inbound_metric = forest
            .phase_metrics()
            .into_iter()
            .find(|metric| metric.kind == AccountPhaseKind::Inbound)
            .expect("inbound metric");
        assert_eq!(inbound_metric.coordinator_fold_nanos, 0);

        let outbound = forest
            .apply_outbound(
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| {
                    Ok::<_, BatchError>(ResidentAccountAction::<u64, ()>::Keep(()))
                },
            )
            .expect("final seal");
        serial = serial
            .updated(account(0x123, 0).as_bytes().to_vec(), 20, digest(20))
            .expect("serial inbound");
        assert_eq!(outbound.accounts_root, serial.root_hash());
    }

    #[test]
    fn abort_entity_round_restores_selected_base_revision_and_exact_retry() {
        let seeds = seeds(&[0x123]);
        let mut forest = ResidentAccountForest::restore(2, 7, seeds).expect("restore");
        let base_root = forest.accounts_root();
        forest
            .apply_inbound_unsealed(base_root, vec![(account(0x123, 0), 20)], put)
            .expect("unsealed inbound");
        assert_eq!(forest.revision(), 8);

        forest.abort_entity_round().expect("abort round");
        assert_eq!(forest.accounts_root(), base_root);
        assert_eq!(forest.revision(), 7);

        forest
            .apply_inbound_unsealed(base_root, vec![(account(0x123, 0), 20)], put)
            .expect("exact retry inbound");
        let retried = forest
            .apply_outbound(vec![(account(0x123, 0), 30)], put)
            .expect("exact retry outbound");

        let mut fresh = ResidentAccountForest::restore(
            2,
            7,
            vec![(account(0x123, 0), 0x123 + 10, digest(0x123 + 10))],
        )
        .expect("fresh");
        fresh
            .apply_inbound_unsealed(base_root, vec![(account(0x123, 0), 20)], put)
            .expect("fresh inbound");
        let expected = fresh
            .apply_outbound(vec![(account(0x123, 0), 30)], put)
            .expect("fresh outbound");
        assert_eq!(retried.revision, expected.revision);
        assert_eq!(retried.accounts_root, expected.accounts_root);
        assert_eq!(retried.rows, expected.rows);
    }

    #[test]
    fn outbound_continuation_and_read_stay_on_resident_workers() {
        let initial = seeds(&[0x123, 0x456]);
        let mut forest = ResidentAccountForest::restore(2, 1, initial).expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(root, vec![(account(0x123, 0), 20)], put)
            .expect("inbound");
        forest
            .apply_outbound(vec![(account(0x123, 0), 30)], put)
            .expect("outbound");
        let continued = forest
            .apply_outbound_continue(
                OutboundContinuationKind::SettlementHankoAttach,
                vec![(account(0x456, 0), 40)],
                put,
            )
            .expect("continue outbound");
        assert_eq!(continued.rows, vec![(account(0x456, 0), digest(40), 40)]);
        assert_eq!(forest.active_overlay_dirty_len(), 2);

        let rows = forest
            .read_outbound(
                vec![(account(0x123, 0), ()), (account(0x456, 0), ())],
                |_account_id, current, base, ()| Ok((*current, base.copied())),
            )
            .expect("worker-local read");
        assert_eq!(
            rows,
            vec![
                (account(0x123, 0), (30, Some(0x123 + 10))),
                (account(0x456, 0), (40, Some(0x456 + 10))),
            ]
        );
    }

    #[test]
    fn same_digest_put_replaces_only_the_resident_envelope() {
        let account_id = account(0x123, 0);
        let committed = digest(7);
        let mut forest = ResidentAccountForest::restore(
            2,
            5,
            vec![(account_id, "before".to_string(), committed)],
        )
        .expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(
                root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| Ok::<_, BatchError>(ResidentAccountAction::Keep(())),
            )
            .expect("open round");
        let batch = forest
            .apply_outbound(vec![(account_id, ())], move |_account_id, current, ()| {
                assert_eq!(current.map(String::as_str), Some("before"));
                Ok(ResidentAccountAction::Put {
                    value: "after".to_string(),
                    value_digest: committed,
                    result: (),
                })
            })
            .expect("replace envelope");

        assert_eq!(batch.accounts_root, root);
        assert_eq!(forest.revision(), 5);
        let checkpoint = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((current.clone(), previous.cloned()))
            })
            .expect("checkpoint");
        assert_eq!(
            checkpoint.rows,
            vec![(
                account_id,
                ("after".to_string(), Some("before".to_string()))
            )]
        );
    }

    #[test]
    fn repeated_exports_share_the_durable_base_and_matching_inbound_acknowledges_latest() {
        let initial = seeds(&[0, 1]);
        let mut forest = ResidentAccountForest::restore(2, 5, initial).expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(root, vec![(account(0, 0), 100)], put)
            .expect("inbound");
        forest
            .apply_outbound(vec![(account(1, 0), 101)], put)
            .expect("outbound");
        let first = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("first checkpoint export");
        assert_eq!(first.base_revision, 5);
        assert_eq!(
            first.rows,
            vec![
                (account(0, 0), (100, Some(10))),
                (account(1, 0), (101, Some(11))),
            ]
        );

        forest
            .apply_outbound(vec![(account(1, 0), 202)], put)
            .expect("replace candidate before reconciliation");
        let second = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("second checkpoint export");
        assert_eq!(second.base_revision, first.base_revision);
        assert_eq!(
            second.rows,
            vec![
                (account(0, 0), (100, Some(10))),
                (account(1, 0), (202, Some(11))),
            ]
        );

        forest
            .apply_inbound(second.accounts_root, vec![(account(0, 0), 102)], put)
            .expect("matching inbound implicitly acknowledges latest export");
        let next = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("next checkpoint");
        assert_eq!(next.rows, vec![(account(0, 0), (102, Some(100)))]);
        assert_eq!(next.base_revision, second.revision);
    }

    #[test]
    fn failed_checkpoint_callback_leaves_every_worker_dirty_for_exact_retry() {
        let initial = seeds(&[0, 1]);
        let mut forest = ResidentAccountForest::restore(2, 5, initial).expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(root, vec![(account(0, 0), 100), (account(1, 0), 101)], put)
            .expect("inbound");
        let fail = account(1, 0);
        let error = forest
            .export_checkpoint_dirty(move |account_id, current, previous| {
                if account_id == fail {
                    return Err(BatchError::EmptyBatch);
                }
                Ok((*current, previous.copied()))
            })
            .expect_err("encoding failure");
        assert_eq!(error, BatchError::EmptyBatch);

        let retried = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("retry all dirty rows");
        assert_eq!(
            retried.rows,
            vec![
                (account(0, 0), (100, Some(10))),
                (account(1, 0), (101, Some(11))),
            ]
        );
        let repeated = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("export remains repeatable before implicit ack");
        assert_eq!(repeated.base_revision, retried.base_revision);
        assert_eq!(repeated.rows, retried.rows);
    }

    #[test]
    fn selecting_the_base_drops_pending_export_but_keeps_dirty_baseline() {
        let initial = seeds(&[0]);
        let mut forest = ResidentAccountForest::restore(1, 5, initial).expect("restore");
        let base_root = forest.accounts_root();
        forest
            .apply_inbound(base_root, vec![(account(0, 0), 100)], put)
            .expect("inbound");
        forest
            .apply_outbound(Vec::<(AccountId, u64)>::new(), put)
            .expect("outbound");
        forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("pending export");

        forest
            .apply_inbound(
                base_root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| Ok(ResidentAccountAction::Keep(())),
            )
            .expect("parent selects durable base");
        assert!(forest.pending_checkpoint.is_none());
        assert_eq!(forest.checkpoint_revision, 5);
        assert!(!forest.checkpoint_workers.is_empty());
    }

    #[test]
    fn failed_matching_inbound_rolls_back_checkpoint_ack_and_keeps_pending_export() {
        let initial = seeds(&[0]);
        let mut forest = ResidentAccountForest::restore(1, 5, initial).expect("restore");
        let base_root = forest.accounts_root();
        forest
            .apply_inbound(base_root, vec![(account(0, 0), 100)], put)
            .expect("inbound");
        forest
            .apply_outbound(Vec::<(AccountId, u64)>::new(), put)
            .expect("outbound");
        let pending = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("pending export");

        let error = forest
            .apply_inbound(
                pending.accounts_root,
                vec![(account(0, 0), ())],
                |_account_id, _current, ()| {
                    Err::<ResidentAccountAction<u64, ()>, _>(BatchError::EmptyBatch)
                },
            )
            .expect_err("failed inbound must not acknowledge checkpoint");
        assert_eq!(error, BatchError::EmptyBatch);
        assert_eq!(forest.checkpoint_revision, 5);
        assert!(forest.pending_checkpoint.is_some());

        let retried = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("same checkpoint retries after failed inbound");
        assert_eq!(retried.base_revision, pending.base_revision);
        assert_eq!(retried.accounts_root, pending.accounts_root);
        assert_eq!(retried.rows, pending.rows);
    }

    #[test]
    fn rolled_back_uncheckpointed_creation_nets_to_no_dirty_row() {
        let mut forest = ResidentAccountForest::<u64>::restore(2, 1, Vec::new()).expect("restore");
        let root = forest.accounts_root();
        forest
            .apply_inbound(
                root,
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| Ok(ResidentAccountAction::Keep(())),
            )
            .expect("empty inbound");
        forest
            .apply_outbound(vec![(account(0, 0), 50)], put)
            .expect("create candidate");
        forest
            .apply_outbound(
                Vec::<(AccountId, ())>::new(),
                |_account_id, _current, ()| Ok(ResidentAccountAction::Keep(())),
            )
            .expect("reset candidate");
        let checkpoint = forest
            .export_checkpoint_dirty(|_account_id, current, previous| {
                Ok((*current, previous.copied()))
            })
            .expect("net-empty checkpoint");
        assert!(checkpoint.rows.is_empty());
        assert_eq!(checkpoint.accounts_root, root);
    }

    #[test]
    fn resident_round_root_is_identical_with_1_2_4_8_16_workers() {
        let seeds = (0..4096)
            .map(|shard| (account(shard, 0), shard as u64, digest(shard as u64)))
            .collect::<Vec<_>>();
        let mut serial = serial_map(&seeds);
        let expected_seed_root = serial.root_hash();
        let inbound = (0..4096)
            .step_by(7)
            .map(|shard| (account(shard, 0), (shard as u64) + 10_000))
            .rev()
            .collect::<Vec<_>>();
        for (account_id, value) in &inbound {
            serial = serial
                .updated(account_id.as_bytes().to_vec(), *value, digest(*value))
                .expect("serial inbound");
        }
        let outbound = (0..4096)
            .step_by(11)
            .map(|shard| (account(shard, 0), (shard as u64) + 20_000))
            .rev()
            .collect::<Vec<_>>();
        for (account_id, value) in &outbound {
            serial = serial
                .updated(account_id.as_bytes().to_vec(), *value, digest(*value))
                .expect("serial outbound");
        }
        let expected_final_root = serial.root_hash();

        for workers in [1, 2, 4, 8, 16] {
            let mut forest = ResidentAccountForest::restore(workers, 7, seeds.clone())
                .expect("resident restore");
            assert_eq!(forest.worker_count(), workers);
            assert_eq!(forest.len(), 4096);
            assert_eq!(forest.revision(), 7);
            assert_eq!(forest.accounts_root(), expected_seed_root);
            let inbound_result = forest
                .apply_inbound(expected_seed_root, inbound.clone(), put)
                .expect("resident inbound");
            assert_eq!(
                inbound_result
                    .rows
                    .iter()
                    .map(|(account_id, _, _)| *account_id)
                    .collect::<Vec<_>>(),
                inbound
                    .iter()
                    .map(|(account_id, _)| *account_id)
                    .collect::<Vec<_>>()
            );
            let outbound_result = forest
                .apply_outbound(outbound.clone(), put)
                .expect("resident outbound");
            assert_eq!(outbound_result.revision, 9);
            assert_eq!(outbound_result.accounts_root, expected_final_root);
            assert_eq!(
                outbound_result
                    .rows
                    .iter()
                    .map(|(account_id, _, _)| *account_id)
                    .collect::<Vec<_>>(),
                outbound
                    .iter()
                    .map(|(account_id, _)| *account_id)
                    .collect::<Vec<_>>()
            );
        }
    }
}
