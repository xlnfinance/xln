//! Replay one production-native WAL range from an independent base DB copy.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;
use xln_rscore_runtime::DurableRuntimeProcessor;
use xln_rscore_runtime::decode_storage_payload;
use xln_rscore_runtime::processor::{EntityRoute, EntityRouteTable};
use xln_rscore_runtime::restore::{
    concrete_wal_source_from_native, decode_concrete_runtime_wal_frame,
};
use xln_rscore_runtime::storage::native::{NativeRuntimeStore, NativeStorageConfig};

use super::{
    assert_source_commitments, direct_payment_count, sole_entity_commitment, sole_entity_replica,
    sole_entity_state,
};
use crate::native_genesis::{NativeGenesisConfig, create_native_genesis_replay_processor};

#[derive(Debug)]
pub struct NativeV1ReplayMetrics {
    pub frames: u64,
    pub entity_inputs: u64,
    pub account_inputs: u64,
    pub direct_payments: u64,
    pub outputs: u64,
    pub elapsed: Duration,
    pub setup: Duration,
    pub source_decode: Duration,
    pub reconcile: Duration,
    pub processor_wall: Duration,
    pub verification: Duration,
    pub final_drain: Duration,
    pub apply: Duration,
    pub projection: Duration,
    pub projection_input: Duration,
    pub projection_machine: Duration,
    pub projection_meta: Duration,
    pub projection_context: Duration,
    pub projection_checkpoint: Duration,
    pub projection_encode: Duration,
    pub storage: Duration,
    pub publication: Duration,
    pub storage_prepare_validate: Duration,
    pub storage_batch_build: Duration,
    pub storage_db_write_sync: Duration,
    pub storage_directory_sync: Duration,
    pub storage_post_commit: Duration,
    pub barrier_wait_for_previous_commit: Duration,
    pub committer_busy: Duration,
    pub committer_idle: Duration,
    pub accounts_root: String,
    pub transcript_digest: String,
    pub runtime_frame_hash: String,
    pub frame_sequence_digest: String,
    pub metadata_digest: String,
    pub entity_event_digest: String,
    pub entity_effect_digest: String,
    pub apply_profile: xln_rscore_runtime::RuntimeApplyPhaseProfile,
    pub account_phase_metrics: Vec<xln_rscore_batch::AccountPhaseMetric>,
}

fn add_wall_decomposition(
    metrics: &mut NativeV1ReplayMetrics,
    report: &xln_rscore_runtime::RuntimeProcessReport,
) {
    let timings = report.timings;
    metrics.projection_input += timings.projection_input;
    metrics.projection_machine += timings.projection_machine;
    metrics.projection_meta += timings.projection_meta;
    metrics.projection_context += timings.projection_context;
    metrics.projection_checkpoint += timings.projection_checkpoint;
    metrics.projection_encode += timings.projection_encode;
    metrics.storage += timings.storage;
    metrics.publication += timings.publication;
    metrics.storage_prepare_validate += timings.storage_prepare_validate;
    metrics.storage_batch_build += timings.storage_batch_build;
    metrics.storage_db_write_sync += timings.storage_db_write_sync;
    metrics.storage_directory_sync += timings.storage_directory_sync;
    metrics.storage_post_commit += timings.storage_post_commit;
    metrics.barrier_wait_for_previous_commit += timings.barrier_wait_for_previous_commit;
    metrics.committer_busy += timings.committer_busy;
    metrics.committer_idle += timings.committer_idle;
    if let Some(profile) = &report.apply_profile {
        metrics.apply_profile.fit += profile.fit;
        metrics.apply_profile.resident_core += profile.resident_core;
        metrics.apply_profile.post_core_prepare += profile.post_core_prepare;
        metrics.apply_profile.certification += profile.certification;
        metrics.apply_profile.settlement_attach += profile.settlement_attach;
        metrics.apply_profile.post_cert_j += profile.post_cert_j;
        metrics.apply_profile.residual += profile.residual;
        metrics.apply_profile.total += profile.total;
        metrics.apply_profile.entity_groups = metrics
            .apply_profile
            .entity_groups
            .saturating_add(profile.entity_groups);
        metrics.apply_profile.entity_txs_selected = metrics
            .apply_profile
            .entity_txs_selected
            .saturating_add(profile.entity_txs_selected);
        metrics.apply_profile.account_inputs = metrics
            .apply_profile
            .account_inputs
            .saturating_add(profile.account_inputs);
        metrics.apply_profile.settlement_hankos = metrics
            .apply_profile
            .settlement_hankos
            .saturating_add(profile.settlement_hankos);
        metrics.apply_profile.post_cert_j_actions = metrics
            .apply_profile
            .post_cert_j_actions
            .saturating_add(profile.post_cert_j_actions);
    }
}

fn add(total: &mut u64, value: usize, label: &str) -> Result<(), String> {
    let value = u64::try_from(value).map_err(|_| format!("NATIVE_REPLAY_COUNT:{label}"))?;
    *total = total
        .checked_add(value)
        .ok_or_else(|| format!("NATIVE_REPLAY_COUNT:{label}"))?;
    Ok(())
}

fn replay_routes(
    source: &mut NativeRuntimeStore,
    source_height: u64,
) -> Result<EntityRouteTable, String> {
    let mut routes = BTreeMap::<String, (String, String)>::new();
    for height in 1..=source_height {
        let frame = source
            .read_durable_frame(height)
            .map_err(|error| format!("NATIVE_REPLAY_ROUTE_SOURCE:{height}:{error}"))?;
        for (index, bytes) in frame.outputs.iter().enumerate() {
            let value = decode_storage_payload(bytes)
                .map_err(|error| format!("NATIVE_REPLAY_ROUTE_DECODE:{height}:{index}:{error}"))?;
            let Some(row) = value.as_object() else {
                return Err(format!("NATIVE_REPLAY_ROUTE_ROW:{height}:{index}"));
            };
            let Some(runtime_id) = row.get("runtimeId") else {
                continue;
            };
            let field = |name: &str| {
                row.get(name)
                    .and_then(serde_json::Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_ascii_lowercase)
                    .ok_or_else(|| format!("NATIVE_REPLAY_ROUTE_FIELD:{height}:{index}:{name}"))
            };
            let entity_id = field("entityId")?;
            let route = (
                runtime_id
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_ascii_lowercase)
                    .ok_or_else(|| {
                        format!("NATIVE_REPLAY_ROUTE_FIELD:{height}:{index}:runtimeId")
                    })?,
                field("signerId")?,
            );
            if let Some(previous) = routes.insert(entity_id.clone(), route.clone())
                && previous != route
            {
                return Err(format!("NATIVE_REPLAY_ROUTE_CONFLICT:{entity_id}"));
            }
        }
    }
    EntityRouteTable::new(
        routes
            .into_iter()
            .map(|(target_entity_id, route)| EntityRoute {
                target_entity_id,
                target_runtime_id: route.0,
                target_signer_id: route.1,
                websocket_url: Some("ws://127.0.0.1:1/ws".into()),
            }),
    )
    .map_err(|error| format!("NATIVE_REPLAY_ROUTES:{error}"))
}

/// Same domains and lowercase 0x-prefixed digest strings as the TS
/// transition oracle in hlt/parity/native-wal/verify.ts. These independent
/// streams make the event, effect and replica metadata comparisons explicit.
struct NativeTranscript {
    transitions: Sha256,
    events: Sha256,
    effects: Sha256,
    frames: Sha256,
    metadata: Sha256,
}

impl NativeTranscript {
    fn new() -> Self {
        Self {
            transitions: Sha256::new(),
            frames: Sha256::new_with_prefix(b"xln.hlt.native-wal.frames.v1\0"),
            events: Sha256::new_with_prefix(b"xln.hlt.native-wal.events.v1\0"),
            effects: Sha256::new_with_prefix(b"xln.hlt.native-wal.effects.v1\0"),
            metadata: Sha256::new_with_prefix(b"xln.hlt.native-wal.metadata.v1\0"),
        }
    }
}

fn replay_frame(
    source: &mut NativeRuntimeStore,
    processor: &mut DurableRuntimeProcessor,
    height: u64,
    metrics: &mut NativeV1ReplayMetrics,
    evidence: &mut NativeTranscript,
) -> Result<(), String> {
    let source_decode_started = Instant::now();
    let source_frame = source
        .read_durable_frame(height)
        .map_err(|error| format!("NATIVE_REPLAY_SOURCE:{height}:{error}"))?;
    let source_frame = concrete_wal_source_from_native(source_frame)
        .map_err(|error| format!("NATIVE_REPLAY_SOURCE:{height}:{error}"))?;
    let decoded = decode_concrete_runtime_wal_frame(&source_frame)
        .map_err(|error| format!("NATIVE_REPLAY_DECODE:{height}:{error}"))?;
    metrics.direct_payments = metrics
        .direct_payments
        .checked_add(direct_payment_count(&decoded.input)?)
        .ok_or_else(|| "NATIVE_REPLAY_COUNT:directPayments".to_string())?;
    metrics.source_decode += source_decode_started.elapsed();
    let reconcile_started = Instant::now();
    processor
        .reconcile_exact_replay_input(&decoded.input)
        .map_err(|error| format!("NATIVE_REPLAY_RECONCILE:{height}:{error}"))?;
    metrics.reconcile += reconcile_started.elapsed();
    let process_started = Instant::now();
    let report = processor
        .process_exact_replay(decoded.input, source_frame.outputs())
        .map_err(|error| format!("NATIVE_REPLAY_PROCESS:{height}:{error}"))?;
    metrics.processor_wall += process_started.elapsed();
    let verification_started = Instant::now();
    let commitments = report
        .commitments
        .as_ref()
        .ok_or_else(|| format!("NATIVE_REPLAY_COMMITMENTS:{height}"))?;
    assert_source_commitments(height, &source_frame, commitments)?;
    evidence
        .events
        .update(encode_hex_prefixed(&commitments.events_parity_digest));
    evidence.effects.update(encode_hex_prefixed(
        &commitments.entity_effects_parity_digest,
    ));
    evidence
        .metadata
        .update(encode_hex_prefixed(&commitments.replica_meta_digest));
    metrics.runtime_frame_hash = encode_hex_prefixed(&commitments.runtime_frame_hash);
    // Fixed-width triples from the verified replay, including empty frames.
    evidence.frames.update(&metrics.runtime_frame_hash);
    evidence
        .frames
        .update(encode_hex_prefixed(&commitments.post_state_hash));
    evidence
        .frames
        .update(encode_hex_prefixed(&commitments.runtime_outputs_digest));
    let transcript = &mut evidence.transitions;
    transcript.update(height.to_be_bytes());
    transcript.update(commitments.runtime_frame_hash);
    transcript.update(commitments.post_state_hash);
    transcript.update(commitments.events_parity_digest);
    transcript.update(commitments.entity_effects_parity_digest);
    transcript.update(commitments.runtime_outputs_digest);
    transcript.update((report.runtime_entity_inputs as u64).to_be_bytes());
    transcript.update((report.account_inputs as u64).to_be_bytes());
    for entity in &commitments.entities {
        transcript.update(entity.entity_id);
        transcript.update(entity.certified_frame_hash);
        transcript.update(entity.state_root);
        transcript.update(entity.accounts_root);
    }
    add(
        &mut metrics.entity_inputs,
        report.runtime_entity_inputs,
        "entityInputs",
    )?;
    add(
        &mut metrics.account_inputs,
        report.account_inputs,
        "accountInputs",
    )?;
    add(&mut metrics.outputs, report.outputs_published, "outputs")?;
    metrics.frames += 1;
    metrics.apply += report.timings.apply;
    metrics.projection += report.timings.projection;
    add_wall_decomposition(metrics, &report);
    if !commitments.entities.is_empty() {
        metrics.accounts_root =
            encode_hex_prefixed(&sole_entity_commitment(commitments)?.accounts_root);
    }
    metrics.verification += verification_started.elapsed();
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn replay_native_v1(
    source_database: impl AsRef<Path>,
    replay_database: impl AsRef<Path>,
    genesis: NativeGenesisConfig,
    runtime_seed: &str,
    runtime_signer_label: &str,
    entity_signer_label: &str,
    workers: usize,
) -> Result<NativeV1ReplayMetrics, String> {
    let setup_started = Instant::now();
    if workers == 0 || source_database.as_ref() == replay_database.as_ref() {
        return Err("NATIVE_REPLAY_ARGUMENTS".into());
    }
    let mut source = NativeRuntimeStore::open(source_database, NativeStorageConfig::default())
        .map_err(|error| format!("NATIVE_REPLAY_SOURCE_OPEN:{error}"))?;
    let source_height = source.latest_height();
    if source_height == 0 {
        return Err("NATIVE_REPLAY_SOURCE_EMPTY".into());
    }
    let routes = replay_routes(&mut source, source_height)?;

    let ready = create_native_genesis_replay_processor(
        replay_database,
        genesis,
        runtime_seed,
        runtime_signer_label,
        entity_signer_label,
        workers,
        routes,
    )?;
    let mut processor = ready.processor;
    let restored_height = processor
        .replica()
        .map_err(|error| format!("NATIVE_REPLAY_GENESIS:{error}"))?
        .state
        .height;
    if restored_height != 0 {
        return Err(format!("NATIVE_REPLAY_GENESIS_HEIGHT:{restored_height}"));
    }

    let mut metrics = NativeV1ReplayMetrics {
        frames: 0,
        entity_inputs: 0,
        account_inputs: 0,
        direct_payments: 0,
        outputs: 0,
        elapsed: Duration::ZERO,
        setup: setup_started.elapsed(),
        source_decode: Duration::ZERO,
        reconcile: Duration::ZERO,
        processor_wall: Duration::ZERO,
        verification: Duration::ZERO,
        final_drain: Duration::ZERO,
        apply: Duration::ZERO,
        projection: Duration::ZERO,
        projection_input: Duration::ZERO,
        projection_machine: Duration::ZERO,
        projection_meta: Duration::ZERO,
        projection_context: Duration::ZERO,
        projection_checkpoint: Duration::ZERO,
        projection_encode: Duration::ZERO,
        storage: Duration::ZERO,
        publication: Duration::ZERO,
        storage_prepare_validate: Duration::ZERO,
        storage_batch_build: Duration::ZERO,
        storage_db_write_sync: Duration::ZERO,
        storage_directory_sync: Duration::ZERO,
        storage_post_commit: Duration::ZERO,
        barrier_wait_for_previous_commit: Duration::ZERO,
        committer_busy: Duration::ZERO,
        committer_idle: Duration::ZERO,
        accounts_root: String::new(),
        transcript_digest: String::new(),
        runtime_frame_hash: String::new(),
        entity_event_digest: String::new(),
        entity_effect_digest: String::new(),
        frame_sequence_digest: String::new(),
        metadata_digest: String::new(),
        apply_profile: xln_rscore_runtime::RuntimeApplyPhaseProfile::default(),
        account_phase_metrics: Vec::new(),
    };
    let mut transcript = NativeTranscript::new();
    let started = Instant::now();
    for height in 1..=source_height {
        replay_frame(
            &mut source,
            &mut processor,
            height,
            &mut metrics,
            &mut transcript,
        )?;
    }
    let final_drain_started = Instant::now();
    if let Some(final_commit) = processor
        .sync_committed()
        .map_err(|error| format!("NATIVE_REPLAY_FINAL_COMMIT:{error}"))?
    {
        add(
            &mut metrics.outputs,
            final_commit.outputs_published,
            "outputs",
        )?;
        add_wall_decomposition(&mut metrics, &final_commit);
    }
    metrics.final_drain = final_drain_started.elapsed();
    let replica = processor
        .replica()
        .map_err(|error| format!("NATIVE_REPLAY_FINAL:{error}"))?;
    if replica.state.height != source_height {
        return Err(format!(
            "NATIVE_REPLAY_FINAL_HEIGHT:expected={source_height}:actual={}",
            replica.state.height,
        ));
    }
    metrics.accounts_root = encode_hex_prefixed(&sole_entity_state(replica)?.accounts_root);
    metrics.transcript_digest = encode_hex_prefixed(&transcript.transitions.finalize());
    metrics.entity_event_digest = encode_hex_prefixed(&transcript.events.finalize());
    metrics.entity_effect_digest = encode_hex_prefixed(&transcript.effects.finalize());
    metrics.frame_sequence_digest = encode_hex_prefixed(&transcript.frames.finalize());
    metrics.metadata_digest = encode_hex_prefixed(&transcript.metadata.finalize());
    metrics.account_phase_metrics = sole_entity_replica(replica)?
        .accounts
        .account_phase_metrics();
    metrics.elapsed = started.elapsed();
    Ok(metrics)
}
