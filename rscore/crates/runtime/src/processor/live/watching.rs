//! The jurisdiction watchers of a live Runtime, one for each local seat on a current board.
//!
//! A thread reads the chain and the writer only takes its finished answers, so a node that is slow, silent or behind
//! never holds up an Account. TS reads asynchronously for the same reason.
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::thread::{Builder, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};
use xln_rscore_batch::AccountId;
use xln_rscore_entity_kernel::ExternalWalletState;

use super::{
    DurableRuntimeProcessor, ResidentRuntimeService, ResidentRuntimeServiceError,
    RuntimeProcessReport, canonical_field, canonical_text, canonical_u64, parse_address,
    parse_word, wall_clock_ms,
};
use crate::j_watcher::{
    DisputeReferences, JWatcherError, capture_startup_target, read_initial_watcher_anchor,
    reconcile_recovery_frontier, recover_dispute_references,
};
use crate::machine::{
    build_local_j_prefix_entity_input, build_pending_local_j_prefix_entity_input,
};
use crate::{
    FinalizedJHeader, FinalizedWatcherCursor, HttpJsonRpc, JWatcherConfig, JWatcherPoll,
    RewindJHistory, RuntimeEntityInput, RuntimeTx, WatchedExternalWallet, observation_from_poll,
    poll_finalized_j_events,
};

const JBLOCK_LIVENESS_INTERVAL: u64 = 100;
const J_WATCHER_MAX_BLOCKS_PER_POLL: u64 = 256;
/// TS `nextWatcherRpcBackoffMs`.
const MIN_RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(30);

/// What one read of the chain found. Nothing of it counts before the writer commits it.
enum JReading {
    /// Another block replaced the restored one at this height.
    Replaced(u64, [u8; 32]),
    Recovered(FinalizedWatcherCursor),
    Polled(JWatcherPoll),
}

/// Dispute bytes between the shared cursor and the certified anchor have no durable cache and are read again.
#[derive(Clone, Copy)]
struct Recovery {
    durable_height: u64,
    earliest_start: Option<u64>,
}

pub(super) struct LiveJWatcher {
    rpc: HttpJsonRpc,
    pub(super) config: JWatcherConfig,
    pub(super) cursor: FinalizedWatcherCursor,
    pub(super) signer_id: String,
    jurisdiction_ref: String,
    pub(super) depository_text: String,
    poll_interval: Duration,
    pub(super) next_poll: Instant,
    /// The last wait after a failed read. Zero while the node answers.
    pub(super) retry_after: Duration,
    reading: Option<JoinHandle<Result<JReading, JWatcherError>>>,
    pending_scan: Option<PendingJScan>,
    recovery: Option<Recovery>,
    /// The chain replaced blocks that were read but not certified: start again from the certified anchor.
    is_outdated: bool,
    pub(super) startup_target: u64,
    pub(super) authenticated_through: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PendingJScan {
    base_height: u64,
    scanned_through: u64,
    tip_hash: [u8; 32],
    headers: Vec<FinalizedJHeader>,
}

fn fault(reason: impl ToString) -> ResidentRuntimeServiceError {
    ResidentRuntimeServiceError::JWatcher(reason.to_string())
}

impl LiveJWatcher {
    fn stack(&self) -> (u64, [u8; 20]) {
        (self.config.chain_id, self.config.depository_address)
    }

    fn slot<'a>(
        &self,
        replica: &'a crate::RuntimeReplica,
    ) -> Result<
        (
            &'a crate::RuntimeEntityState,
            &'a crate::RuntimeEntityReplica,
        ),
        ResidentRuntimeServiceError,
    > {
        replica
            .entity_slot(self.config.entity_id.as_bytes(), &self.signer_id)
            .ok_or_else(|| fault("ENTITY_SLOT_MISSING"))
    }

    fn start_reading(
        &mut self,
        read: impl FnOnce(
            HttpJsonRpc,
            JWatcherConfig,
            FinalizedWatcherCursor,
        ) -> Result<JReading, JWatcherError>
        + Send
        + 'static,
    ) {
        let (rpc, config, cursor) = (self.rpc.clone(), self.config.clone(), self.cursor.clone());
        let reader = Builder::new()
            .name("xln-j-reader".into())
            .spawn(move || read(rpc, config, cursor));
        match reader {
            Ok(reader) => self.reading = Some(reader),
            Err(error) => self.retry_later(&JWatcherError::Rpc(error.to_string())),
        }
    }

    /// The finished read, or nothing while the node still answers or has to be asked again.
    fn take_reading(&mut self) -> Result<Option<JReading>, ResidentRuntimeServiceError> {
        let Some(reader) = self.reading.take_if(|reader| reader.is_finished()) else {
            return Ok(None);
        };
        match reader.join().map_err(|_| fault("READER_PANICKED"))? {
            Ok(reading) => {
                self.retry_after = Duration::ZERO;
                let window = &mut self.config.max_blocks_per_poll;
                *window = (*window * 2).min(J_WATCHER_MAX_BLOCKS_PER_POLL);
                Ok(Some(reading))
            }
            Err(error) if error.is_transient() => {
                self.retry_later(&error);
                Ok(None)
            }
            Err(error) => Err(fault(error)),
        }
    }

    /// Nothing was committed, so the same range is read again. A node that throttles must be able to answer a whole
    /// range some day, so each failure also halves it.
    fn retry_later(&mut self, error: &JWatcherError) {
        self.is_outdated = self.recovery.is_none()
            && matches!(error, JWatcherError::RangeChanged(height)
                if *height == self.cursor.scanned_through);
        self.config.max_blocks_per_poll = (self.config.max_blocks_per_poll / 2).max(1);
        self.retry_after = (self.retry_after * 2).clamp(MIN_RETRY, MAX_RETRY);
        self.next_poll = Instant::now() + self.retry_after;
        eprintln!("J_WATCHER_RETRY:{}:{error}", self.jurisdiction_ref);
    }
}

/// Audit the certified anchor and the restored private suffix before any receipt is read.
fn recover(
    rpc: &HttpJsonRpc,
    config: &JWatcherConfig,
    mut certified: FinalizedWatcherCursor,
    restored: Option<(u64, [u8; 32])>,
    recovery: Recovery,
) -> Result<JReading, JWatcherError> {
    if certified.block_hash.is_none() {
        // This is a configured scan start, NOT certified history. Read only this
        // exact parent header; normal polling rechecks it and authenticates all receipts.
        certified.block_hash = read_initial_watcher_anchor(rpc, certified.scanned_through)?;
    }
    if let Some((height, hash)) = reconcile_recovery_frontier(rpc, &certified, restored)? {
        return Ok(JReading::Replaced(height, hash));
    }
    let Recovery {
        durable_height,
        earliest_start,
    } = recovery;
    recover_dispute_references(rpc, config, &certified, durable_height, earliest_start)
        .map(JReading::Recovered)
}

impl ResidentRuntimeService {
    #[cfg(test)]
    pub(crate) fn is_recovering_j_history(&self) -> bool {
        self.j_watchers
            .iter()
            .any(|watcher| watcher.recovery.is_some())
    }

    pub(super) fn poll_and_commit_j_watcher(
        &mut self,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        self.refresh_j_watchers()?;
        for _ in 0..self.j_watchers.len() {
            let mut watcher = self.j_watchers.pop_front().expect("bounded watcher queue");
            let report = self.advance_j_watcher(&mut watcher)?;
            self.j_watchers.push_back(watcher);
            if report.is_some() {
                return Ok(report);
            }
        }
        Ok(None)
    }

    /// Imported Entities join and a seat that left its board goes: it never certifies another block and would hold
    /// back the cursor that all seats share. A kept watcher keeps its scan.
    fn refresh_j_watchers(&mut self) -> Result<(), ResidentRuntimeServiceError> {
        let targets = self
            .j_watchers
            .iter()
            .map(|watcher| (watcher.stack(), watcher.startup_target))
            .collect::<BTreeMap<_, _>>();
        let replica = self.processor.replica()?;
        let mut watched = BTreeSet::new();
        for watcher in std::mem::take(&mut self.j_watchers) {
            let id = *watcher.config.entity_id.as_bytes();
            let is_served = match replica.entity_slot(&id, &watcher.signer_id) {
                Some((_, live)) => is_current_board_watcher(live)?,
                None => false,
            };
            if is_served && !watcher.is_outdated {
                watched.insert((id, watcher.signer_id.clone()));
                self.j_watchers.push_back(watcher);
            }
        }
        for mut watcher in live_j_watchers(&mut self.processor, &watched)? {
            if let Some(target) = targets.get(&watcher.stack()) {
                watcher.startup_target = *target;
            }
            self.j_watchers.push_back(watcher);
        }
        Ok(())
    }

    fn commit_j_frame(
        &mut self,
        input: Option<RuntimeEntityInput>,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        let report = self
            .process_entity_inputs_at(input.into_iter().collect(), None, wall_clock_ms()?)?
            .ok_or_else(|| fault("RUNTIME_FRAME_NOT_PRODUCED"))?;
        self.sync_committed()?
            .ok_or_else(|| fault("FSYNC_REPORT_MISSING"))?;
        Ok(Some(report))
    }

    fn advance_j_watcher(
        &mut self,
        watcher: &mut LiveJWatcher,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        match watcher.take_reading()? {
            Some(JReading::Replaced(height, hash)) => {
                self.pending_runtime_txs
                    .push_back(RuntimeTx::RewindJHistory(RewindJHistory {
                        entity_id: *watcher.config.entity_id.as_bytes(),
                        signer_id: watcher.signer_id.clone(),
                        jurisdiction_ref: watcher.jurisdiction_ref.clone(),
                        conflicting_height: height,
                        conflicting_block_hash: hash,
                    }));
                return self.commit_j_frame(None);
            }
            Some(JReading::Recovered(cursor)) => {
                watcher.cursor = cursor;
                watcher.recovery = None;
            }
            Some(JReading::Polled(poll)) => return self.commit_j_poll(watcher, poll),
            None => {}
        }
        if watcher.recovery.is_none()
            && let Some(prefix) = build_pending_local_j_prefix_entity_input(
                self.processor.replica()?,
                watcher.config.entity_id.as_bytes(),
                &watcher.signer_id,
            )
            .map_err(fault)?
        {
            return self.commit_j_frame(Some(prefix));
        }
        if watcher.reading.is_some() || Instant::now() < watcher.next_poll {
            return Ok(None);
        }
        if let Some(recovery) = watcher.recovery {
            let (state, live) = watcher.slot(self.processor.replica()?)?;
            let metadata = live.replica_metadata();
            let height = restored_entity_j_height(metadata, &state.entity)?;
            let restored = if height > watcher.cursor.scanned_through {
                committed_cursor_hash(metadata, &state.entity, height)?.map(|hash| (height, hash))
            } else {
                None
            };
            watcher.start_reading(move |rpc, config, certified| {
                recover(&rpc, &config, certified, restored, recovery)
            });
            return Ok(None);
        }
        watcher.next_poll = Instant::now() + watcher.poll_interval;
        if let Some(cursor) = self.certified_j_cursor(watcher)? {
            self.pending_runtime_txs.push_back(watcher_cursor_tx(
                watcher.depository_text.clone(),
                watcher.config.chain_id,
                &cursor,
            ));
            return self.commit_j_frame(None);
        }
        if !self.delivery_ready && watcher.authenticated_through >= watcher.startup_target {
            return Ok(None);
        }
        let entity = &watcher.slot(self.processor.replica()?)?.0.entity;
        let (finalized, wallets) = (
            entity.last_finalized_j_height,
            watched_external_wallets(entity.external_wallet.as_ref()),
        );
        watcher.config.last_finalized_j_height = finalized;
        watcher.config.external_wallets = wallets;
        watcher.start_reading(|rpc, config, cursor| {
            poll_finalized_j_events(&rpc, &config, &cursor).map(JReading::Polled)
        });
        Ok(None)
    }

    /// The shared cursor covers every served Entity: it passes only what all of them certified, and its evidence
    /// includes what each of them has read.
    fn certified_j_cursor(
        &self,
        watcher: &LiveJWatcher,
    ) -> Result<Option<FinalizedWatcherCursor>, ResidentRuntimeServiceError> {
        let replica = self.processor.replica()?;
        let same_stack = || {
            let others = self.j_watchers.iter();
            let others = others.filter(move |other| other.stack() == watcher.stack());
            others.chain([watcher])
        };
        let mut certified = u64::MAX;
        for seat in same_stack() {
            if seat.recovery.is_some() {
                return Ok(None);
            }
            certified = certified.min(seat.slot(replica)?.0.entity.last_finalized_j_height);
        }
        let durable = durable_watcher_cursor_height(
            replica,
            watcher.config.chain_id,
            &watcher.depository_text,
        )?;
        let scanned = watcher.cursor.scanned_through;
        let Some(height) = certified_watcher_cursor_candidate(scanned, certified, durable) else {
            return Ok(None);
        };
        let mut dispute_references = DisputeReferences::default();
        for seat in same_stack() {
            dispute_references.merge(&seat.cursor.dispute_references.through(height));
        }
        Ok(Some(FinalizedWatcherCursor {
            dispute_references,
            scanned_through: height,
            block_hash: None,
        }))
    }

    fn commit_j_poll(
        &mut self,
        watcher: &mut LiveJWatcher,
        poll: JWatcherPoll,
    ) -> Result<Option<RuntimeProcessReport>, ResidentRuntimeServiceError> {
        let entity = &watcher.slot(self.processor.replica()?)?.0.entity;
        let wallets = watched_external_wallets(entity.external_wallet.as_ref());
        if wallets != watcher.config.external_wallets {
            // A frame changed the watched wallets while this range was read without their transfers.
            watcher.next_poll = Instant::now();
            return Ok(None);
        }
        watcher.authenticated_through = poll.cursor.scanned_through;
        if poll.cursor == watcher.cursor {
            return Ok(None);
        }
        let pending = extend_pending_j_scan(watcher.pending_scan.take(), &watcher.cursor, &poll)?;
        let has_semantic_batches = !poll.batches.is_empty() || !poll.registered_tokens.is_empty();
        watcher.cursor = poll.cursor.clone();
        if !has_semantic_batches
            && !j_scan_liveness_due(pending.scanned_through, entity.last_finalized_j_height)
        {
            watcher.pending_scan = Some(pending);
            return Ok(None);
        }
        let observation = observation_from_poll(
            watcher.config.entity_id.clone(),
            watcher.signer_id.clone(),
            watcher.jurisdiction_ref.clone(),
            JWatcherPoll {
                registered_tokens: Vec::new(),
                cursor: poll.cursor,
                headers: pending.headers,
                batches: poll.batches,
            },
        )
        .map_err(fault)?;
        let prefix = build_local_j_prefix_entity_input(self.processor.replica()?, &observation)
            .map_err(fault)?;
        // Match buildRegisteredTokenCursorTx: one authenticated observation
        // per log. The separate certified cursor owns block advancement.
        for token in poll.registered_tokens {
            self.pending_runtime_txs
                .push_back(RuntimeTx::AdvanceJWatcherCursor {
                    depository_address: watcher.depository_text.clone(),
                    chain_id: watcher.config.chain_id,
                    block_number: 0,
                    dispute_references: None,
                    registered_tokens: Some(vec![token]),
                });
        }
        self.pending_runtime_txs
            .extend(ordered_j_observation_txs(&observation));
        self.commit_j_frame(prefix)
    }
}

/// Fix the block that each chain has to reach before this Runtime may deliver.
pub(super) fn capture_startup_targets(
    watchers: &mut VecDeque<LiveJWatcher>,
) -> Result<(), ResidentRuntimeServiceError> {
    let mut targets = BTreeMap::new();
    for watcher in watchers {
        let target = match targets.get(&watcher.stack()) {
            Some(target) => *target,
            None => capture_startup_target(&watcher.rpc, &watcher.config).map_err(fault)?,
        };
        targets.insert(watcher.stack(), target);
        watcher.startup_target = target;
    }
    Ok(())
}

/// The one committed jurisdiction of this stack.
fn committed_j_replica<'a>(
    replica: &'a crate::RuntimeReplica,
    chain_id: u64,
    depository: &str,
) -> Result<&'a Map<String, Value>, ResidentRuntimeServiceError> {
    let rows = replica.durable.j_replicas().as_array();
    let mut matches = rows
        .ok_or_else(|| fault("J_REPLICAS_ARRAY"))?
        .iter()
        .filter_map(|row| row[1].as_object())
        .filter(|row| {
            let address = row.get("contracts").and_then(|v| v["depository"].as_str());
            row.get("chainId").and_then(Value::as_u64) == Some(chain_id)
                && address.is_some_and(|address| address.eq_ignore_ascii_case(depository))
        });
    match (matches.next(), matches.next()) {
        (Some(row), None) => Ok(row),
        (None, _) => Err(fault("J_REPLICA_NOT_FOUND")),
        _ => Err(fault("J_REPLICA_AMBIGUOUS")),
    }
}

type WatcherDisputeStarts = BTreeMap<([u8; 32], String), Option<u64>>;

// Read current Account heads once per new Entity watcher; never historical frames.
// Only start coordinates cross the worker boundary, not Account replicas.
fn watcher_dispute_starts(
    processor: &mut DurableRuntimeProcessor,
    watched: &BTreeSet<([u8; 32], String)>,
) -> Result<WatcherDisputeStarts, ResidentRuntimeServiceError> {
    let requests = processor
        .replica()?
        .state
        .e_replicas
        .iter()
        .filter(|(key, _)| !watched.contains(&(key.entity_id, key.signer_id.clone())))
        .map(|(key, state)| {
            let ids = state
                .entity
                .known_accounts
                .iter()
                .map(|id| {
                    xln_rscore_engine::EntityId::parse(id)
                        .map(|id| AccountId::from_bytes(*id.as_bytes()))
                        .map_err(fault)
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok((key.clone(), ids))
        })
        .collect::<Result<Vec<_>, ResidentRuntimeServiceError>>()?;
    let mut starts = BTreeMap::new();
    for (key, ids) in requests {
        let rows = processor.read_account_views(&key, ids, |account| {
            Ok(account
                .replica()
                .envelope()
                .field("activeDispute")
                .and_then(|value| canonical_field(value, "observedBlockNumber"))
                .cloned()
                .unwrap_or(xln_rscore_protocol::CanonicalValue::Null))
        })?;
        let start = rows
            .iter()
            .filter_map(|(_, value)| canonical_u64(Some(value)))
            .min();
        starts.insert((key.entity_id, key.signer_id), start);
    }
    Ok(starts)
}

/// Nothing here asks a node, so a chain that does not answer can not keep an Entity from being opened.
pub(super) fn live_j_watchers(
    processor: &mut DurableRuntimeProcessor,
    watched: &BTreeSet<([u8; 32], String)>,
) -> Result<VecDeque<LiveJWatcher>, ResidentRuntimeServiceError> {
    let starts = watcher_dispute_starts(processor, watched)?;
    let replica = processor.replica()?;
    let mut candidates = Vec::new();
    for (entity_key, entity_replica) in &replica.e_replicas {
        if watched.contains(&(entity_key.entity_id, entity_key.signer_id.clone())) {
            continue;
        }
        let Some(entity_state) = replica.state.e_replicas.get(entity_key) else {
            return Err(fault("ENTITY_STATE_MISSING"));
        };
        if !is_current_board_watcher(entity_replica)? {
            continue;
        }
        let Some(jurisdiction) = entity_replica
            .entity_consensus
            .state
            .authority
            .config
            .jurisdiction
            .as_ref()
        else {
            continue;
        };
        let xln_rscore_protocol::CanonicalValue::Object(fields) = jurisdiction else {
            return Err(fault("JURISDICTION_OBJECT"));
        };
        let get = |name: &str| {
            fields
                .iter()
                .find_map(|(key, value)| (key == name).then_some(value))
        };
        let chain_id = canonical_u64(get("chainId")).ok_or_else(|| fault("CHAIN_ID_MISSING"))?;
        let depository_text =
            canonical_text(get("depositoryAddress")).ok_or_else(|| fault("DEPOSITORY_MISSING"))?;
        let entity_registry_text = canonical_text(get("entityRegistryAddress"))
            .ok_or_else(|| fault("ENTITY_REGISTRY_MISSING"))?;
        let depository_address =
            parse_address(&depository_text).ok_or_else(|| fault("DEPOSITORY_INVALID"))?;
        let entity_registry_address =
            parse_address(&entity_registry_text).ok_or_else(|| fault("ENTITY_REGISTRY_INVALID"))?;
        let j_replica = committed_j_replica(replica, chain_id, &depository_text)?;
        if !j_replica
            .get("contracts")
            .and_then(|value| value.get("entityRegistry"))
            .and_then(Value::as_str)
            .is_some_and(|address| address.eq_ignore_ascii_case(&entity_registry_text))
        {
            return Err(fault("ENTITY_REGISTRY_MISMATCH"));
        }
        let endpoint = j_replica
            .get("rpcs")
            .and_then(Value::as_array)
            .and_then(|rows| rows.iter().find_map(Value::as_str))
            .ok_or_else(|| fault("RPC_MISSING"))?;
        // Entity history owns its authenticated recovery anchor. The shared J
        // cursor may lag a committed Entity certificate (including at the first
        // checkpoint); clamping to it asks for a pruned historical hash and can
        // halt recovery. Other Entities resume their own anchors independently.
        let cursor_height =
            committed_entity_j_height(entity_replica.replica_metadata(), &entity_state.entity)?;
        let confirmation_depth = j_replica
            .get("watcherConfirmationDepth")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let block_delay = j_replica
            .get("blockDelayMs")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0)
            .unwrap_or(1_000.0);
        let rpc = HttpJsonRpc::for_committed_j(endpoint, j_replica).map_err(fault)?;
        let deployment = j_replica
            .get("entityRegistryDeploymentBlock")
            .and_then(Value::as_u64);
        let metadata = entity_replica.replica_metadata();
        let cursor_hash = if unobserved_deployment_boundary(
            metadata,
            &entity_state.entity,
            deployment,
            cursor_height,
        ) {
            None
        } else {
            committed_cursor_hash(metadata, &entity_state.entity, cursor_height)?
        };
        candidates.push(LiveJWatcher {
            rpc,
            config: JWatcherConfig {
                chain_id,
                depository_address,
                entity_registry_address,
                entity_id: xln_rscore_engine::EntityId::parse(&format!(
                    "0x{}",
                    hex::encode(entity_key.entity_id)
                ))
                .map_err(fault)?,
                // Each read takes both anew.
                erc20_tokens: BTreeMap::new(),
                external_wallets: BTreeMap::new(),
                confirmation_depth,
                max_blocks_per_poll: J_WATCHER_MAX_BLOCKS_PER_POLL,
                last_finalized_j_height: entity_state.entity.last_finalized_j_height,
                entity_registry_deployment_block: deployment,
            },
            cursor: FinalizedWatcherCursor {
                dispute_references: j_replica
                    .get("disputeReferences")
                    .map(|v| serde_json::from_value(v.clone()))
                    .transpose()
                    .map_err(|e| fault(format!("DISPUTE_REFERENCE_RESTORE:{e}")))?
                    .unwrap_or_default(),
                scanned_through: cursor_height,
                block_hash: cursor_hash,
            },
            signer_id: entity_replica.signer_id.clone(),
            jurisdiction_ref: format!("stack:{chain_id}:{}", depository_text.to_ascii_lowercase()),
            depository_text: depository_text.to_ascii_lowercase(),
            poll_interval: Duration::from_millis(block_delay.ceil().min(u64::MAX as f64) as u64),
            next_poll: Instant::now(),
            retry_after: Duration::ZERO,
            reading: None,
            pending_scan: None,
            is_outdated: false,
            recovery: Some(Recovery {
                durable_height: durable_watcher_cursor_height(replica, chain_id, &depository_text)?,
                earliest_start: starts
                    .get(&(entity_key.entity_id, entity_key.signer_id.clone()))
                    .copied()
                    .flatten(),
            }),
            startup_target: 0,
            authenticated_through: 0,
        });
    }
    Ok(candidates.into())
}

fn is_current_board_watcher(
    replica: &crate::RuntimeEntityReplica,
) -> Result<bool, ResidentRuntimeServiceError> {
    let config = &replica.entity_consensus.state.authority.config;
    let signer = replica.signer_id.trim();
    let validators = config
        .validators
        .iter()
        .filter(|value| value.trim().eq_ignore_ascii_case(signer))
        .count();
    if validators == 0 {
        return Ok(false);
    }
    let shares = config
        .shares
        .iter()
        .filter(|(value, _)| value.trim().eq_ignore_ascii_case(signer))
        .map(|(_, shares)| *shares)
        .collect::<Vec<_>>();
    if validators != 1 || !matches!(shares.as_slice(), [share] if *share > 0) {
        return Err(fault(format!("CURRENT_BOARD_SIGNER_INVALID:{signer}")));
    }
    Ok(true)
}

/// The committed wallets decide which token logs of a range concern this Entity.
fn watched_external_wallets(
    wallet: Option<&ExternalWalletState>,
) -> BTreeMap<[u8; 20], WatchedExternalWallet> {
    let mut owners = BTreeMap::<_, WatchedExternalWallet>::new();
    let Some(wallet) = wallet else {
        return owners;
    };
    for (owner, value) in wallet.balances() {
        let watched = owners.entry(owner).or_default();
        watched.balances.insert(value.token_address, value.j_height);
    }
    for (owner, value) in wallet.allowances() {
        let watched = owners.entry(owner).or_default();
        let key = (value.token_address, value.spender);
        watched.allowances.insert(key, value.j_height);
    }
    owners
}

fn committed_entity_j_height(
    metadata: &Value,
    state: &xln_rscore_entity_kernel::EntityStateSlice,
) -> Result<u64, ResidentRuntimeServiceError> {
    if restored_entity_j_height(metadata, state)? < state.last_finalized_j_height {
        return Err(fault("ENTITY_CURSOR_BELOW_FINALITY"));
    }
    Ok(state.last_finalized_j_height)
}

fn restored_entity_j_height(
    metadata: &Value,
    state: &xln_rscore_entity_kernel::EntityStateSlice,
) -> Result<u64, ResidentRuntimeServiceError> {
    match metadata
        .get("jHistory")
        .and_then(|history| history.get("scannedThroughHeight"))
    {
        Some(Value::Number(value)) => value.as_u64().ok_or_else(|| fault("ENTITY_CURSOR_INVALID")),
        Some(_) => Err(fault("ENTITY_CURSOR_INVALID")),
        None => Ok(state.last_finalized_j_height),
    }
}

pub(super) fn durable_watcher_cursor_height(
    replica: &crate::RuntimeReplica,
    chain_id: u64,
    depository: &str,
) -> Result<u64, ResidentRuntimeServiceError> {
    let j_replica = committed_j_replica(replica, chain_id, depository)?;
    match crate::canonical_value_from_tagged_json(
        j_replica
            .get("blockNumber")
            .ok_or_else(|| fault("CURSOR_MISSING"))?,
    )
    .map_err(fault)?
    {
        xln_rscore_protocol::CanonicalValue::BigInt(value) => {
            u64::try_from(value).map_err(|_| fault("CURSOR_INVALID"))
        }
        _ => Err(fault("CURSOR_INVALID")),
    }
}

fn unobserved_deployment_boundary(
    metadata: &Value,
    state: &xln_rscore_entity_kernel::EntityStateSlice,
    deployment: Option<u64>,
    height: u64,
) -> bool {
    deployment.and_then(|value| value.checked_sub(1)) == Some(height)
        && state.last_finalized_j_height == height
        && state.j_history_finality.is_none()
        && metadata.get("jHistory").is_none_or(Value::is_null)
}

fn committed_cursor_hash(
    metadata: &Value,
    state: &xln_rscore_entity_kernel::EntityStateSlice,
    height: u64,
) -> Result<Option<[u8; 32]>, ResidentRuntimeServiceError> {
    if height == 0 {
        return Ok(None);
    }
    if state.last_finalized_j_height == height
        && let Some(finality) = state.j_history_finality.as_ref()
    {
        let json = crate::tagged_json_from_canonical_value(finality).map_err(fault)?;
        if let Some(hash) = json.get("tipBlockHash").and_then(Value::as_str) {
            return parse_word(hash)
                .map(Some)
                .ok_or_else(|| fault("CURSOR_HASH_INVALID"));
        }
    }
    if let Some(history) = metadata.get("jHistory") {
        if history.get("scannedThroughHeight").and_then(Value::as_u64) == Some(height)
            && let Some(hash) = history.get("tipBlockHash").and_then(Value::as_str)
        {
            return parse_word(hash)
                .map(Some)
                .ok_or_else(|| fault("CURSOR_HASH_INVALID"));
        }
        if let Some(rows) = history
            .get("blockHashes")
            .and_then(|value| value.get("value"))
            .and_then(Value::as_array)
            && let Some(hash) = rows.iter().find_map(|row| {
                let pair = row.as_array()?;
                (pair.first()?.as_u64() == Some(height))
                    .then(|| pair.get(1)?.as_str())
                    .flatten()
            })
        {
            return parse_word(hash)
                .map(Some)
                .ok_or_else(|| fault("CURSOR_HASH_INVALID"));
        }
    }
    Err(fault(format!("CURSOR_HASH_MISSING:{height}")))
}

fn extend_pending_j_scan(
    pending: Option<PendingJScan>,
    cursor: &FinalizedWatcherCursor,
    poll: &JWatcherPoll,
) -> Result<PendingJScan, ResidentRuntimeServiceError> {
    if pending.as_ref().is_some_and(|value| {
        value.scanned_through != cursor.scanned_through || cursor.block_hash != Some(value.tip_hash)
    }) {
        return Err(fault("PENDING_SCAN_CURSOR_MISMATCH"));
    }
    let base_height = pending
        .as_ref()
        .map_or(cursor.scanned_through, |value| value.base_height);
    let mut headers = pending.map_or_else(Vec::new, |value| value.headers);
    let expected_first = headers
        .last()
        .map_or(cursor.scanned_through + 1, |value| value.j_height + 1);
    if poll.headers.first().map(|value| value.j_height) != Some(expected_first)
        || poll
            .headers
            .windows(2)
            .any(|pair| pair[0].j_height + 1 != pair[1].j_height)
        || poll.headers.last().map(|value| value.j_height) != Some(poll.cursor.scanned_through)
    {
        return Err(fault("PENDING_SCAN_HEADER_RANGE"));
    }
    headers.extend(poll.headers.iter().cloned());
    let tip_hash = poll
        .cursor
        .block_hash
        .ok_or_else(|| fault("PENDING_SCAN_TIP_HASH"))?;
    Ok(PendingJScan {
        base_height,
        scanned_through: poll.cursor.scanned_through,
        tip_hash,
        headers,
    })
}

fn certified_watcher_cursor_candidate(
    transient_scanned_height: u64,
    certified_height: u64,
    durable_height: u64,
) -> Option<u64> {
    let candidate = transient_scanned_height.min(certified_height);
    (candidate > durable_height).then_some(candidate)
}

fn j_scan_liveness_due(scanned_through: u64, entity_base_height: u64) -> bool {
    scanned_through.saturating_sub(entity_base_height) >= JBLOCK_LIVENESS_INTERVAL
}

fn ordered_j_observation_txs(observation: &crate::j_watcher::ObserveJRange) -> Vec<RuntimeTx> {
    let mut txs = observation
        .batches
        .iter()
        .map(|batch| {
            RuntimeTx::ObserveJRange(crate::j_watcher::ObserveJRange {
                scanned_through_height: batch.j_height,
                tip_block_hash: batch.j_block_hash,
                headers_present: false,
                headers: Vec::new(),
                batches: vec![batch.clone()],
                ..observation.clone()
            })
        })
        .collect::<Vec<_>>();
    txs.push(RuntimeTx::ObserveJRange(crate::j_watcher::ObserveJRange {
        batches: Vec::new(),
        ..observation.clone()
    }));
    txs
}

fn watcher_cursor_tx(
    depository_address: String,
    chain_id: u64,
    cursor: &FinalizedWatcherCursor,
) -> RuntimeTx {
    RuntimeTx::AdvanceJWatcherCursor {
        registered_tokens: None,
        depository_address,
        chain_id,
        dispute_references: (cursor.dispute_references != Default::default())
            .then(|| cursor.dispute_references.through(cursor.scanned_through)),
        block_number: cursor.scanned_through,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn custody_import_at_deployment_minus_one_is_not_a_missing_certified_cursor() {
        let mut state =
            xln_rscore_entity_kernel::EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 0);
        state.last_finalized_j_height = 2;
        assert!(unobserved_deployment_boundary(
            &json!({}),
            &state,
            Some(3),
            2
        ));
        assert!(committed_cursor_hash(&json!({}), &state, 2).is_err());
        assert!(!unobserved_deployment_boundary(
            &json!({}),
            &state,
            Some(4),
            2
        ));
        assert!(!unobserved_deployment_boundary(&json!({}), &state, None, 2));
        assert!(!unobserved_deployment_boundary(
            &json!({"jHistory":{}}),
            &state,
            Some(3),
            2
        ));
        state.j_history_finality = Some(
            crate::canonical_value_from_tagged_json(
                &json!({"tipBlockHash":format!("0x{}","ab".repeat(32))}),
            )
            .unwrap(),
        );
        assert!(!unobserved_deployment_boundary(
            &json!({}),
            &state,
            Some(3),
            2
        ));
        assert_eq!(
            committed_cursor_hash(&json!({}), &state, 2).unwrap(),
            Some([0xab; 32])
        );
    }
    #[test]
    fn recovery_uses_entity_anchor_when_shared_j_cursor_lags() {
        let hash = format!("0x{}", "3b".repeat(32));
        let metadata = json!({"jHistory": {
            "scannedThroughHeight": 29, "tipBlockHash": hash,
            "blockHashes": {"__xlnType":"Map", "value":[[29, hash]]}
        }});
        let mut state =
            xln_rscore_entity_kernel::EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 0);
        state.last_finalized_j_height = 29;
        state.j_history_finality =
            Some(crate::canonical_value_from_tagged_json(&json!({"tipBlockHash":hash})).unwrap());
        let height = committed_entity_j_height(&metadata, &state).unwrap();
        assert_eq!(height, 29);
        assert_eq!(
            committed_cursor_hash(&metadata, &state, height).unwrap(),
            Some([0x3b; 32])
        );
        // A shared cursor of 24 is not permission to invent an old hash.
        assert!(committed_cursor_hash(&metadata, &state, 24).is_err());
    }

    #[test]
    fn restart_recovery_target_excludes_unfinalized_local_42_above_certified_41() {
        let metadata = json!({"jHistory": {"scannedThroughHeight": 42,
            "tipBlockHash": format!("0x{}", "aa".repeat(32))}});
        let mut state =
            xln_rscore_entity_kernel::EntityStateSlice::empty(format!("0x{}", "11".repeat(32)), 0);
        state.last_finalized_j_height = 41;
        assert_eq!(committed_entity_j_height(&metadata, &state).unwrap(), 41);
    }

    #[test]
    fn watcher_cursor_uses_its_chain_height_not_runtime_global_maximum() {
        let cursor = FinalizedWatcherCursor {
            dispute_references: Default::default(),
            scanned_through: 73,
            block_hash: Some([0x44; 32]),
        };
        assert_eq!(
            watcher_cursor_tx("0x1111".into(), 31338, &cursor),
            RuntimeTx::AdvanceJWatcherCursor {
                registered_tokens: None,
                depository_address: "0x1111".into(),
                chain_id: 31338,
                dispute_references: None,
                block_number: 73,
            }
        );
    }

    fn watcher_poll(from: u64, through: u64) -> JWatcherPoll {
        JWatcherPoll {
            registered_tokens: Vec::new(),
            cursor: FinalizedWatcherCursor {
                dispute_references: Default::default(),
                scanned_through: through,
                block_hash: Some([u8::try_from(through).expect("small height"); 32]),
            },
            headers: (from..=through)
                .map(|height| FinalizedJHeader {
                    j_height: height,
                    j_block_hash: [u8::try_from(height).expect("small height"); 32],
                })
                .collect(),
            batches: Vec::new(),
        }
    }

    #[test]
    fn transient_j_scan_keeps_the_complete_suffix_until_liveness_or_semantic_work() {
        let base = FinalizedWatcherCursor::default();
        let first_poll = watcher_poll(1, 21);
        let first = extend_pending_j_scan(None, &base, &first_poll).expect("first suffix");
        assert_eq!(first.base_height, 0);
        assert_eq!(first.headers.len(), 21);
        assert!(first.scanned_through < JBLOCK_LIVENESS_INTERVAL);

        let second_cursor = first_poll.cursor.clone();
        let second_poll = watcher_poll(22, 24);
        let complete = extend_pending_j_scan(Some(first), &second_cursor, &second_poll)
            .expect("complete suffix");
        assert_eq!(complete.headers.len(), 24);
        assert_eq!(
            complete.headers.first().map(|header| header.j_height),
            Some(1)
        );
        assert_eq!(
            complete.headers.last().map(|header| header.j_height),
            Some(24)
        );
    }

    #[test]
    fn transient_j_scan_rejects_a_suffix_gap_instead_of_advancing() {
        let base = FinalizedWatcherCursor::default();
        let first_poll = watcher_poll(1, 21);
        let first = extend_pending_j_scan(None, &base, &first_poll).expect("first suffix");
        let gap = watcher_poll(23, 24);
        assert!(matches!(
            extend_pending_j_scan(Some(first), &first_poll.cursor, &gap),
            Err(ResidentRuntimeServiceError::JWatcher(reason))
                if reason == "PENDING_SCAN_HEADER_RANGE"
        ));
    }

    #[test]
    fn rust_live_j_poll_constants_match_typescript() {
        assert_eq!(JBLOCK_LIVENESS_INTERVAL, 100);
        assert_eq!(J_WATCHER_MAX_BLOCKS_PER_POLL, 256);
        assert!(!j_scan_liveness_due(99, 0));
        assert!(j_scan_liveness_due(100, 0));
        assert!(j_scan_liveness_due(101, 0));
        assert!(!j_scan_liveness_due(149, 50));
        assert!(j_scan_liveness_due(150, 50));
    }

    #[test]
    fn certified_cursor_waits_for_authenticated_transient_rescan_after_restart() {
        assert_eq!(certified_watcher_cursor_candidate(0, 120, 0), None);
        assert_eq!(certified_watcher_cursor_candidate(120, 120, 0), Some(120),);
        assert_eq!(certified_watcher_cursor_candidate(120, 120, 120), None);
    }

    #[test]
    fn semantic_j_blocks_precede_one_header_only_scan_tip_in_chain_order() {
        let batch = |height: u64| xln_rscore_entity_kernel::FinalizedJEventBatch {
            j_height: height,
            j_block_hash: [u8::try_from(height).expect("small height"); 32],
            events: Vec::new(),
            dispute_finalization_evidence: Vec::new(),
            reserve_updates: Vec::new(),
            account_claims: Vec::new(),
        };
        let observation = crate::j_watcher::ObserveJRange {
            entity_id: xln_rscore_engine::EntityId::parse(&format!("0x{}", "11".repeat(32)))
                .expect("entity id"),
            signer_id: format!("0x{}", "22".repeat(20)),
            jurisdiction_ref: format!("stack:31337:0x{}", "33".repeat(20)),
            scanned_through_height: 24,
            tip_block_hash: [24; 32],
            headers_present: true,
            headers: (1..=24)
                .map(|height| FinalizedJHeader {
                    j_height: height,
                    j_block_hash: [u8::try_from(height).expect("small height"); 32],
                })
                .collect(),
            batches: vec![batch(22), batch(24)],
        };
        let txs = ordered_j_observation_txs(&observation);
        let observed = txs
            .iter()
            .map(|tx| match tx {
                RuntimeTx::ObserveJRange(value) => (
                    value.scanned_through_height,
                    value.headers_present,
                    value.headers.len(),
                    value
                        .batches
                        .iter()
                        .map(|batch| batch.j_height)
                        .collect::<Vec<_>>(),
                ),
                _ => panic!("unexpected RuntimeTx"),
            })
            .collect::<Vec<_>>();
        assert_eq!(
            observed,
            vec![
                (22, false, 0, vec![22]),
                (24, false, 0, vec![24]),
                (24, true, 24, Vec::new()),
            ],
        );
    }
}
