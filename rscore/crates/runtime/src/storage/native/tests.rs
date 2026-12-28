use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};

use rusty_leveldb::{LdbIterator, WriteBatch};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use xln_rscore_protocol::{CanonicalValue, PersistentRadixMap};

use super::keys::runtime_machine_leaf_key;
use super::*;
use crate::{CanonicalRuntimeEntityHash, compute_canonical_runtime_state_hash};

static TEST_DIRECTORY: AtomicU64 = AtomicU64::new(0);

fn temporary_path(label: &str) -> std::path::PathBuf {
    let serial = TEST_DIRECTORY.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "xln-rscore-native-{label}-{}-{serial}",
        std::process::id(),
    ))
}

fn cleanup(path: &std::path::Path) {
    if path.exists() {
        std::fs::remove_dir_all(path).expect("remove isolated test database");
    }
}

#[test]
fn retired_storage_schema_heads_are_rejected_without_compatibility() {
    for schema_version in [4, 5, 8, 9, 10] {
        let bytes = super::codec::encode_head(&super::types::StorageHead {
            schema_version,
            ..super::types::StorageHead::default()
        })
        .expect("encode retired head fixture");
        assert_eq!(
            super::codec::decode_head(&bytes)
                .expect_err("retired schema must be rejected")
                .to_string(),
            "RRS_STORAGE_HEAD:schemaVersion",
        );
    }
}

fn output(value: &str) -> Vec<u8> {
    crate::encode_storage_payload(&CanonicalValue::Object(vec![
        (
            "kind".into(),
            CanonicalValue::String("runtimeOutput".into()),
        ),
        ("value".into(), CanonicalValue::String(value.into())),
    ]))
    .expect("output")
}

fn frame(
    height: u64,
    outputs: Vec<Vec<u8>>,
    checkpoint: Option<CheckpointGraph>,
) -> RuntimeFrameCommit {
    encoded_frame(height, outputs, checkpoint)
        .expect("canonical frame")
        .commit
}

/// Certify every Entity that this checkpoint writes, and give it a manifest.
fn certify_owners(checkpoint: &mut CheckpointGraph) -> Vec<CanonicalRuntimeEntityHash> {
    let owners: BTreeSet<[u8; 32]> = (checkpoint.node_changes.iter())
        .filter(|change| change.value.is_some())
        .map(|change| change.key.as_bytes()[1..33].try_into().unwrap())
        .collect();
    (owners.into_iter())
        .map(|entity_id| {
            let key = PathNodeKey::new([&[0x21], entity_id.as_slice()].concat()).unwrap();
            if !checkpoint
                .node_changes
                .iter()
                .any(|change| change.key == key)
            {
                let value = Some(output("manifest"));
                checkpoint.node_changes.push(PathNodeChange { key, value });
            }
            CanonicalRuntimeEntityHash {
                entity_id,
                hash: [0x22; 32],
                cell_count: 1,
            }
        })
        .collect()
}

fn encoded_frame(
    height: u64,
    outputs: Vec<Vec<u8>>,
    mut checkpoint: Option<CheckpointGraph>,
) -> Result<EncodedRuntimeFrame, RuntimeFrameCodecError> {
    let materialized = checkpoint.is_some();
    let (certified_entities, runtime_machine_root) =
        checkpoint.as_mut().map_or((None, None), |checkpoint| {
            if checkpoint.runtime_machine_leaves.is_empty() {
                checkpoint.runtime_machine_leaves = runtime_machine_fixture().1;
            }
            let mut graph = PersistentRadixMap::empty();
            for leaf in &checkpoint.runtime_machine_leaves {
                let value =
                    crate::decode_storage_payload(&leaf.value_bytes).expect("machine value");
                graph = graph
                    .updated(
                        leaf.path_bytes.clone(),
                        value,
                        Sha256::digest(&leaf.value_bytes).into(),
                    )
                    .expect("machine graph");
            }
            (
                Some(certify_owners(checkpoint)),
                Some(RuntimeMachineGraphRoot {
                    root_hash: graph.root_hash(),
                    leaf_count: checkpoint.runtime_machine_leaves.len() as u64,
                }),
            )
        });
    build_runtime_frame_commit(
        CanonicalRuntimeFrameDraft {
            height,
            timestamp: height,
            prev_frame_hash: [0; 32],
            replica_meta_digest: [0x11; 32],
            runtime_component_digests: vec![],
            materialized_state: materialized,
            certified_entities,
            runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
            runtime_machine_root,
            touched_entities: vec![],
            touched_accounts: vec![],
            touched_book_entities: vec![],
        },
        EntityContextPayloadRows::empty(),
        outputs,
        checkpoint,
    )
}

/// A Hub with more than 20,000 waiting peers used to stop at this commit.
#[test]
fn a_large_outbox_commits_and_the_next_frame_stores_only_its_change() {
    let path = temporary_path("outbox-history");
    let mut store = NativeRuntimeStore::open(&path, NativeStorageConfig::default()).unwrap();
    let first: Vec<Vec<u8>> = (0..20_001)
        .map(|peer| output(&format!("peer-{peer}")))
        .collect();
    let mut second = first[1..].to_vec();
    second.push(output("new-peer"));
    let digests: Vec<String> = [(1, &first), (2, &second)]
        .into_iter()
        .map(|(height, rows)| {
            let encoded = encoded_frame(height, rows.clone(), None).unwrap();
            let digest = format!("0x{}", hex(&encoded.output_digest));
            let token = store.append_encoded_frame(encoded, false).unwrap().0;
            assert_eq!(token.output_count(), 20_001);
            digest
        })
        .collect();
    let body_rows = |store: &mut NativeRuntimeStore, height: u64| {
        let mut prefix = vec![0x1a];
        prefix.extend_from_slice(&height.to_be_bytes());
        let mut iterator = store.database.new_iter().unwrap();
        iterator.seek(&prefix);
        let mut count = 0;
        while let Some((key, _)) = iterator.current() {
            if !key.starts_with(&prefix) {
                break;
            }
            count += 1;
            if !iterator.advance() {
                break;
            }
        }
        count
    };
    assert_eq!(body_rows(&mut store, 1), 20_001);
    assert_eq!(body_rows(&mut store, 2), 1);
    // The outbox of the earlier height still reads as it stood.
    assert_eq!(store.read_durable_frame(1).unwrap().outputs, first);
    assert_eq!(store.read_durable_frame(2).unwrap().outputs, second);
    drop(store);

    let mut reopened = NativeRuntimeStore::open(&path, NativeStorageConfig::default()).unwrap();
    let third = vec![output("new-peer"), output("after-restart")];
    reopened
        .append_frame(frame(3, third.clone(), None))
        .unwrap();
    assert_eq!(body_rows(&mut reopened, 3), 1);
    assert_eq!(reopened.read_durable_frame(3).unwrap().outputs, third);
    drop(reopened);

    let mut reader = crate::RuntimeWalReader::open_owned(&path).unwrap();
    assert_eq!(
        reader.runtime_output_bytes(2, 20_001, &digests[1]).unwrap(),
        second
    );
    assert_eq!(
        reader.runtime_output_bytes(1, 20_001, &digests[0]).unwrap(),
        first
    );
    assert!(matches!(
        reader.runtime_output_bytes(1, 20_000, &digests[0]),
        Err(crate::RuntimeLevelDbError::Output(code)) if code == "OUTPUT_COUNT:expected=20000:actual=20001"
    ));
    drop(reader);
    cleanup(&path);
}

fn runtime_machine_fixture() -> (Value, Vec<RuntimeMachineLeafRow>) {
    let path = json!([]);
    let value = json!({"kind":"container","container":"object"});
    (json!({}), vec![runtime_machine_leaf(path, value)])
}

fn runtime_machine_leaf(path: Value, value: Value) -> RuntimeMachineLeafRow {
    RuntimeMachineLeafRow {
        path_bytes: crate::transport::msgpack::encode_framed(&path).expect("machine path"),
        value_bytes: crate::transport::msgpack::encode_framed(&value).expect("machine value"),
    }
}

fn canonical_only_frame(height: u64) -> RuntimeFrameCommit {
    build_runtime_frame_commit(
        CanonicalRuntimeFrameDraft {
            height,
            timestamp: height,
            prev_frame_hash: [0; 32],
            replica_meta_digest: [0x11; 32],
            runtime_component_digests: vec![],
            materialized_state: false,
            certified_entities: Some(vec![]),
            runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
            runtime_machine_root: None,
            touched_entities: vec![],
            touched_accounts: vec![],
            touched_book_entities: vec![],
        },
        EntityContextPayloadRows::empty(),
        vec![],
        None,
    )
    .expect("canonical-only frame")
    .commit
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn decode_hex(value: &str) -> Vec<u8> {
    (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&value[index..index + 2], 16).expect("fixture hex"))
        .collect()
}

/// Exact bytes emitted by the current TypeScript prepareEntityContextPayloadRows for
/// one leaf of every kind. Keeping the producer bytes here makes Rust prove
/// both graph semantics and msgpackr canonicality instead of testing itself.
fn typescript_entity_context_rows() -> EntityContextPayloadRows {
    let entity = format!("0x{}", "11".repeat(32));
    let signer = format!("0x{}", "22".repeat(20));
    let replica = format!("{entity}:{signer}:2");
    let fixtures = [
        (
            EntityContextPayloadKind::GossipProfile,
            "03d4724093a46b696e64a770726f66696c65a776657273696f6ead676f7373697050726f66696c65d4724191a8656e746974794964c72048111111111111111111111111111111111111111111111111111111111111111102",
        ),
        (
            EntityContextPayloadKind::HtlcEntry,
            "03d4724093a5656e747279a46b696e64a776657273696f6ed4724191a762696e64696e67d4724291a66c6f636b4964c720485555555555555555555555555555555555555555555555555555555555555555a968746c63456e74727902",
        ),
        (
            EntityContextPayloadKind::HtlcOriginated,
            "03d4724093a46b696e64aa6f726967696e61746564a776657273696f6eae68746c634f726967696e61746564d4724191a66c6f636b4964c72048666666666666666666666666666666666666666666666666666666666666666602",
        ),
        (
            EntityContextPayloadKind::PeerAssertions,
            "03d4724093aa617373657274696f6e73a46b696e64a776657273696f6e91d4724192a8656e746974794964a66f6e6c696e65c720484444444444444444444444444444444444444444444444444444444444444444c3ae70656572417373657274696f6e7302",
        ),
        (
            EntityContextPayloadKind::GossipProfileDigests,
            "03d4724094a96368696c644b696e64a764696765737473a46b696e64a776657273696f6ead676f7373697050726f66696c6591c72048855687ee02f6a6eaba342b4c4fbdbc874abc84d52332ffb7e69ae7eaeeea6566aa6469676573745061676502",
        ),
        (
            EntityContextPayloadKind::PeerAssertionDigests,
            "03d4724094a96368696c644b696e64a764696765737473a46b696e64a776657273696f6eae70656572417373657274696f6e7391c720484b5d53f603851c72fdc506ceb80f8abd322478c94b9882abf87f74daa560cd96aa6469676573745061676502",
        ),
        (
            EntityContextPayloadKind::HtlcEntryDigests,
            "03d4724094a96368696c644b696e64a764696765737473a46b696e64a776657273696f6ea968746c63456e74727991c720485bd1e21a4a678d63e78036bcb53f90907fade4c8673d906811ea00076b9b49fdaa6469676573745061676502",
        ),
        (
            EntityContextPayloadKind::HtlcOriginatedDigests,
            "03d4724094a96368696c644b696e64a764696765737473a46b696e64a776657273696f6eae68746c634f726967696e6174656491c720487e636c81875a314af0e12c87be42cee3d7423c50c9b8819971a509096ee4b4b0aa6469676573745061676502",
        ),
        (
            EntityContextPayloadKind::Manifest,
            "03d4724097a6686561646572b468746c63456e7472795061676544696765737473b968746c634f726967696e617465645061676544696765737473a46b696e64b870656572417373657274696f6e5061676544696765737473b270726f66696c655061676544696765737473a776657273696f6ed4724196a8656e746974794964a6686569676874af706172656e744672616d6548617368b170726f706f7365725265706c6963614964b070726f706f7365725369676e65724964a776657273696f6ec72048111111111111111111111111111111111111111111111111111111111111111102c720483333333333333333333333333333333333333333333333333333333333333333d96d3078313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313a307832323232323232323232323232323232323232323232323232323232323232323232323232323232c7144822222222222222222222222222222222222222220191c7204881893d75d920b55dc51153c5fcb320e5687eb9674e5e450794926c22df6c76bb91c72048977f2d42b5f19d715d4e8477bc45d91bb3182f671a7f588a7e2d504497063d22ad656e74697479436f6e7465787491c72048ca9af4c8d4e89209dee02c6338bae69aea941b26a788659cf1e0913c194fecf691c7204852088c07f8acb43385f36a3f60cee59d075a893d581bcd5ffdd6521fe73d89d702",
        ),
    ];
    let rows = fixtures
        .into_iter()
        .map(|(kind, bytes)| {
            EntityContextPayloadRow::new(&replica, kind, 0, decode_hex(bytes))
                .expect("valid TS row")
        })
        .collect();
    EntityContextPayloadRows::validate(rows).expect("complete TS v2 graph")
}

fn frame_with_contexts(height: u64, contexts: EntityContextPayloadRows) -> RuntimeFrameCommit {
    build_runtime_frame_commit(
        CanonicalRuntimeFrameDraft {
            height,
            timestamp: height,
            prev_frame_hash: [0; 32],
            replica_meta_digest: [0x11; 32],
            runtime_component_digests: vec![],
            materialized_state: false,
            certified_entities: None,
            runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
            runtime_machine_root: None,
            touched_entities: vec![],
            touched_accounts: vec![],
            touched_book_entities: vec![],
        },
        contexts,
        vec![],
        None,
    )
    .expect("context frame")
    .commit
}

#[test]
fn all_nine_typescript_context_paths_validate_and_bind_the_frame_ref() {
    let contexts = typescript_entity_context_rows();
    assert_eq!(contexts.rows().len(), 9);
    assert_eq!(
        hex(&contexts.frame_refs()[0].1),
        "b8c775040ca66c46c5ae8d2b3342e15402f44d3393968047d124db2acba98ea5",
    );
    assert_eq!(
        contexts
            .rows()
            .iter()
            .map(|row| row.kind())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([
            EntityContextPayloadKind::Manifest,
            EntityContextPayloadKind::GossipProfile,
            EntityContextPayloadKind::HtlcEntry,
            EntityContextPayloadKind::HtlcOriginated,
            EntityContextPayloadKind::PeerAssertions,
            EntityContextPayloadKind::GossipProfileDigests,
            EntityContextPayloadKind::HtlcEntryDigests,
            EntityContextPayloadKind::HtlcOriginatedDigests,
            EntityContextPayloadKind::PeerAssertionDigests,
        ]),
    );
    let manifest = contexts
        .rows()
        .iter()
        .find(|row| row.kind() == EntityContextPayloadKind::Manifest)
        .expect("manifest");
    let key = manifest.key(17).expect("path key");
    assert_eq!(key[0], 0x14);
    assert_eq!(&key[1..9], &17_u64.to_be_bytes());
    assert_eq!(&key[9..11], &111_u16.to_be_bytes());
    assert_eq!(key[key.len() - 5], EntityContextPayloadKind::Manifest as u8);
    assert_eq!(&key[key.len() - 4..], &0_u32.to_be_bytes());
}

#[test]
fn native_frame_atomically_recovers_the_exact_verified_context_bundle() {
    let path = temporary_path("entity-context");
    cleanup(&path);
    let contexts = typescript_entity_context_rows();
    {
        let mut store =
            NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("open");
        store
            .append_frame(frame_with_contexts(1, contexts.clone()))
            .expect("durable frame and contexts");
    }
    let mut reopened =
        NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("reopen");
    let recovered = reopened.recover().expect("recover");
    assert_eq!(recovered.wal_frames.len(), 1);
    assert_eq!(recovered.wal_frames[0].entity_contexts, contexts);
    drop(reopened);
    cleanup(&path);
}

#[test]
fn cross_j_r7_h29_context_refs_recover_canonical_map_order_across_height_widths() {
    let path = temporary_path("context-ref-height-width");
    cleanup(&path);
    let fixture = typescript_entity_context_rows();
    let signer = format!("0x{}", "22".repeat(20));
    let mut rows = Vec::new();
    let mut replicas = Vec::new();
    for (owner_byte, height) in [("11", 15), ("77", 6)] {
        let owner = format!("0x{}", owner_byte.repeat(32));
        let proposer = format!("{owner}:{signer}");
        let replica = format!("{proposer}:{height}");
        for row in fixture.rows() {
            let value = if row.kind() == EntityContextPayloadKind::Manifest {
                let mut manifest = crate::decode_storage_payload(row.value()).expect("TS manifest");
                manifest["header"]["entityId"] = json!(owner);
                manifest["header"]["proposerReplicaId"] = json!(proposer);
                manifest["header"]["height"] = json!(height);
                crate::transport::msgpack::encode_framed(&manifest).expect("canonical header")
            } else {
                row.value().to_vec()
            };
            rows.push(
                EntityContextPayloadRow::new(&replica, row.kind(), row.index(), value)
                    .expect("complete fixture row under its owner"),
            );
        }
        replicas.push(replica);
    }
    assert!(replicas[0] < replicas[1]);
    assert!(replicas[0].len() > replicas[1].len());
    let contexts = EntityContextPayloadRows::validate(rows).expect("two complete context graphs");
    let commit = frame_with_contexts(1, contexts.clone());
    let decoded = crate::decode_storage_payload(&commit.frame_bytes).expect("canonical frame");
    let refs = decoded["entityContextRefs"]["value"]
        .as_array()
        .expect("Map refs");
    // Canonical MessagePack compares encoded keys: the shorter E6 key comes
    // first even though its owner follows the E15 owner in plain string order.
    assert_eq!(refs[0][0], replicas[1]);
    assert_eq!(refs[1][0], replicas[0]);
    {
        let mut store =
            NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("open");
        store
            .append_frame(commit)
            .expect("append canonical frame and graphs");
    }
    let mut reopened =
        NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("reopen");
    let recovered = reopened
        .recover()
        .expect("recover exact Map membership regardless of encoded key order");
    assert_eq!(recovered.wal_frames.len(), 1);
    assert_eq!(recovered.wal_frames[0].entity_contexts, contexts);

    let mut duplicate = decoded;
    let refs = duplicate["entityContextRefs"]["value"]
        .as_array_mut()
        .expect("refs");
    refs.push(refs[0].clone());
    let duplicate =
        crate::transport::msgpack::encode_framed(&duplicate).expect("duplicate ref bytes");
    assert!(matches!(
        validate_runtime_frame(&duplicate),
        Err(RuntimeFrameCodecError::EntityContext(
            EntityContextPayloadError::FrameRefs
        )),
    ));

    // A valid but altered manifest keeps its child graph intact. Recovery must
    // still reject the changed manifest digest bound by the original frame.
    let manifest = contexts
        .rows()
        .iter()
        .find(|row| {
            row.replica_id() == replicas[1] && row.kind() == EntityContextPayloadKind::Manifest
        })
        .expect("short-key manifest");
    let mut changed = crate::decode_storage_payload(manifest.value()).expect("manifest");
    changed["header"]["parentFrameHash"] = json!(format!("0x{}", "99".repeat(32)));
    let changed =
        crate::transport::msgpack::encode_framed(&changed).expect("changed canonical manifest");
    let mut corruption = WriteBatch::default();
    corruption.put(&manifest.key(1).expect("manifest key"), &changed);
    reopened
        .database
        .write(corruption, true)
        .expect("alter one manifest digest");
    assert!(matches!(
        reopened.recover(),
        Err(NativeStorageError::EntityContext(
            EntityContextPayloadError::FrameRefs
        ))
    ));
    drop(reopened);
    cleanup(&path);
}

#[test]
fn stable_runtime_machine_paths_overwrite_and_prune_only_obsolete_rows() {
    let path = temporary_path("runtime-machine-current");
    cleanup(&path);
    let root = runtime_machine_leaf(json!([]), json!({"kind":"container","container":"object"}));
    let shared_old = runtime_machine_leaf(
        json!([{"kind":"property","name":"shared"}]),
        json!({"kind":"atom","value":1}),
    );
    let old_only = runtime_machine_leaf(
        json!([{"kind":"property","name":"old"}]),
        json!({"kind":"atom","value":"old"}),
    );
    let shared_new = runtime_machine_leaf(
        json!([{"kind":"property","name":"shared"}]),
        json!({"kind":"atom","value":2}),
    );
    let new_only = runtime_machine_leaf(
        json!([{"kind":"property","name":"new"}]),
        json!({"kind":"atom","value":"new"}),
    );
    let first_leaves = vec![root.clone(), shared_old.clone(), old_only.clone()];
    let latest_leaves = vec![root, shared_new.clone(), new_only.clone()];
    let materialized = |runtime_machine_leaves| CheckpointGraph {
        full: false,
        node_changes: Vec::new(),
        runtime_machine_leaves,
    };
    let shared_key = runtime_machine_leaf_key(&shared_old.path_bytes).expect("shared key");
    let old_only_key = runtime_machine_leaf_key(&old_only.path_bytes).expect("old-only key");
    let new_only_key = runtime_machine_leaf_key(&new_only.path_bytes).expect("new-only key");
    let adjacent_key = [vec![0x17], vec![0x77; 32]].concat();
    let adjacent_value = output("adjacent-path-namespace");
    let canonical = canonical_only_frame(2);
    let canonical_bytes = canonical.frame_bytes.clone();
    {
        let mut store = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..NativeStorageConfig::default()
            },
        )
        .expect("open");
        store
            .append_frame(frame(1, vec![], Some(materialized(first_leaves))))
            .expect("first materialized checkpoint");
        assert_eq!(
            store.database.get(&shared_key).map(|value| value.to_vec()),
            Some(shared_old.value_bytes.clone()),
        );
        assert!(store.database.get(&old_only_key).is_some());
        store
            .database
            .put(&adjacent_key, &adjacent_value)
            .expect("adjacent namespace row");

        store.append_frame(canonical).expect("canonical-only frame");
        assert_eq!(
            store
                .read_durable_frame(2)
                .expect("canonical durable frame")
                .frame_bytes,
            canonical_bytes,
        );
        assert!(store.database.get(&shared_key).is_some());
        assert!(store.database.get(&old_only_key).is_some());
    }

    {
        let mut store = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..NativeStorageConfig::default()
            },
        )
        .expect("reopen before replacement");
        store
            .append_frame(frame(3, vec![], Some(materialized(latest_leaves.clone()))))
            .expect("latest materialized checkpoint");
        assert_eq!(
            store.database.get(&shared_key).map(|value| value.to_vec()),
            Some(shared_new.value_bytes.clone()),
        );
        assert!(store.database.get(&old_only_key).is_none());
        assert!(store.database.get(&new_only_key).is_some());
        assert_eq!(
            store
                .database
                .get(&adjacent_key)
                .map(|value| value.to_vec()),
            Some(adjacent_value.clone()),
        );
    }

    let mut reopened = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            checkpoint_period_frames: 100,
            ..NativeStorageConfig::default()
        },
    )
    .expect("reopen");
    let recovered = reopened.recover().expect("recover");
    let checkpoint = recovered.checkpoint.expect("latest checkpoint");
    assert_eq!(checkpoint.height, 3);
    assert_eq!(
        checkpoint
            .runtime_machine_leaves
            .into_iter()
            .map(|leaf| (leaf.path_bytes, leaf.value_bytes))
            .collect::<BTreeMap<_, _>>(),
        latest_leaves
            .into_iter()
            .map(|leaf| (leaf.path_bytes, leaf.value_bytes))
            .collect::<BTreeMap<_, _>>(),
    );
    assert!(recovered.wal_frames.is_empty());
    drop(reopened);
    cleanup(&path);
}

#[test]
fn large_runtime_machine_leaves_chunk_and_a_replacement_prunes_every_stale_chunk() {
    let path = temporary_path("runtime-machine-large-leaf");
    cleanup(&path);
    let root = runtime_machine_leaf(json!([]), json!({"kind":"container","container":"object"}));
    let atom = |name: &str, value: String| {
        runtime_machine_leaf(
            json!([{"kind":"property","name":name}]),
            json!({"kind":"atom","value":value}),
        )
    };
    // A pending J batch's encodedBatch is one atom whose width follows peers.
    let batch = atom("batch", "b".repeat(30_000));
    let gone = atom("gone", "g".repeat(12_000));
    let shrunk = atom("batch", "small".into());
    let physical = |leaf: &RuntimeMachineLeafRow| {
        let key = runtime_machine_leaf_key(&leaf.path_bytes).expect("leaf key");
        super::bounded::physical_rows(&key, &leaf.value_bytes).expect("physical rows")
    };
    let config = NativeStorageConfig {
        checkpoint_period_frames: 1,
        ..NativeStorageConfig::default()
    };
    let materialized = |runtime_machine_leaves| CheckpointGraph {
        full: false,
        node_changes: Vec::new(),
        runtime_machine_leaves,
    };
    let first = vec![root.clone(), batch.clone(), gone.clone()];
    let stale = [physical(&batch), physical(&gone)].concat();
    assert_eq!(stale.len(), 4 + 1 + 2 + 1);
    {
        let mut store = NativeRuntimeStore::open(&path, config.clone()).expect("open");
        store
            .append_frame(frame(1, vec![], Some(materialized(first.clone()))))
            .expect("checkpoint with chunked machine leaves");
        for (key, value) in &stale {
            assert!(value.len() < super::bounded::MAX_PHYSICAL_VALUE_BYTES);
            assert_eq!(
                store.database.get(key).map(|bytes| bytes.to_vec()),
                Some(value.clone())
            );
        }
    }
    // Reopen so the RAM key mirror is rebuilt from the chunked rows on disk.
    let mut store = NativeRuntimeStore::open(&path, config.clone()).expect("reopen");
    let leaf_map = |leaves: Vec<RuntimeMachineLeafRow>| {
        leaves
            .into_iter()
            .map(|leaf| (leaf.path_bytes, leaf.value_bytes))
            .collect::<BTreeMap<_, _>>()
    };
    let recovered = store.recover().expect("recover chunked leaves");
    assert_eq!(
        leaf_map(
            recovered
                .checkpoint
                .expect("checkpoint")
                .runtime_machine_leaves
        ),
        leaf_map(first.clone()),
    );
    let latest = vec![root, shrunk.clone()];
    store
        .append_frame(frame(2, vec![], Some(materialized(latest.clone()))))
        .expect("replacement checkpoint");
    let shrunk_key = runtime_machine_leaf_key(&shrunk.path_bytes).expect("key");
    for (key, _) in &stale {
        if key == &shrunk_key {
            assert_eq!(
                store.database.get(key).map(|bytes| bytes.to_vec()),
                Some(shrunk.value_bytes.clone())
            );
        } else {
            assert!(
                store.database.get(key).is_none(),
                "stale physical row {}",
                hex(key)
            );
        }
    }
    drop(store);
    let mut reopened = NativeRuntimeStore::open(&path, config).expect("reopen latest");
    let checkpoint = reopened
        .recover()
        .expect("recover")
        .checkpoint
        .expect("checkpoint");
    assert_eq!(
        leaf_map(checkpoint.runtime_machine_leaves),
        leaf_map(latest)
    );
    drop(reopened);
    cleanup(&path);
}

#[test]
fn missing_and_orphan_context_paths_are_rejected() {
    let contexts = typescript_entity_context_rows();
    let mut duplicate = contexts.rows().to_vec();
    duplicate.push(duplicate[0].clone());
    assert!(matches!(
        EntityContextPayloadRows::validate(duplicate),
        Err(EntityContextPayloadError::DuplicatePath { .. }),
    ));

    let mut missing = contexts.rows().to_vec();
    missing.retain(|row| row.kind() != EntityContextPayloadKind::HtlcEntry);
    assert!(matches!(
        EntityContextPayloadRows::validate(missing),
        Err(EntityContextPayloadError::Missing {
            kind: "htlcEntry",
            ..
        }),
    ));

    let source = contexts
        .rows()
        .iter()
        .find(|row| row.kind() == EntityContextPayloadKind::HtlcEntry)
        .expect("entry");
    let mut orphan = contexts.rows().to_vec();
    orphan.push(
        EntityContextPayloadRow::new(
            source.replica_id(),
            source.kind(),
            1,
            source.value().to_vec(),
        )
        .expect("canonical orphan"),
    );
    assert!(matches!(
        EntityContextPayloadRows::validate(orphan),
        Err(EntityContextPayloadError::Orphan {
            kind: "htlcEntry",
            index: 1,
            ..
        }),
    ));
}

#[test]
fn context_rows_require_canonical_framed_msgpack_below_the_frame_bound() {
    let replica = format!("0x{}:0x{}:2", "11".repeat(32), "22".repeat(20));
    assert!(matches!(
        EntityContextPayloadRow::new(
            &replica,
            EntityContextPayloadKind::Manifest,
            0,
            vec![0x03, 0xcc, 0x01],
        ),
        Err(EntityContextPayloadError::NonCanonical),
    ));
    // Every row is bounded on disk, so a leaf's logical size may pass 10 KB
    // (a peer-sized Profile or onion layer); only a whole-frame row is refused.
    for kind in [
        EntityContextPayloadKind::Manifest,
        EntityContextPayloadKind::HtlcEntry,
    ] {
        assert!(!matches!(
            EntityContextPayloadRow::new(&replica, kind, 0, vec![0x03; 10_000]),
            Err(EntityContextPayloadError::RowBytes(_)),
        ));
    }
    assert!(matches!(
        EntityContextPayloadRow::new(
            replica,
            EntityContextPayloadKind::HtlcEntry,
            0,
            vec![0x03; MAX_ENTITY_CONTEXT_ROW_BYTES],
        ),
        Err(EntityContextPayloadError::RowBytes(
            MAX_ENTITY_CONTEXT_ROW_BYTES
        )),
    ));
}

fn large_context_rows(replica: &str) -> EntityContextPayloadRows {
    let entity = replica.split(':').next().expect("entity");
    let signer = replica.split(':').nth(1).expect("signer");
    let context = json!({
        "version":1,"proposerReplicaId":replica,"entityId":entity,
        "proposerSignerId":signer,"parentFrameHash":"genesis","height":2,
        "gossipProfiles":[{"entityId":format!("0x{}", "aa".repeat(32)),"pad":"p".repeat(20_000)}],
        "peerAssertions":[],
        "htlc":{"version":1,"entries":[{"pad":"e".repeat(20_000)}],"originated":[]}
    });
    let canonical = crate::canonical_value_from_tagged_json(&context).expect("context");
    crate::processor::prepare_entity_context_rows(replica, &canonical).expect("large rows")
}

#[test]
fn large_context_leaves_use_canonical_chunks_and_recover_exactly() {
    let path = temporary_path("entity-context-large-leaf");
    cleanup(&path);
    let replica = format!("0x{}:0x{}", "11".repeat(32), "22".repeat(20));
    let contexts = large_context_rows(&replica);
    let large = contexts
        .rows()
        .iter()
        .filter(|row| row.value().len() >= super::bounded::MAX_PHYSICAL_VALUE_BYTES)
        .collect::<Vec<_>>();
    assert_eq!(
        large.iter().map(|row| row.kind()).collect::<BTreeSet<_>>(),
        BTreeSet::from([
            EntityContextPayloadKind::GossipProfile,
            EntityContextPayloadKind::HtlcEntry,
        ]),
    );
    {
        let mut store =
            NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("open");
        store
            .append_frame(frame_with_contexts(1, contexts.clone()))
            .expect("durable frame with chunked context leaves");
        for row in &large {
            let physical = super::bounded::physical_rows(&row.key(1).expect("key"), row.value())
                .expect("rows");
            assert_eq!(physical.len(), 4);
            for (key, value) in &physical {
                assert!(value.len() < super::bounded::MAX_PHYSICAL_VALUE_BYTES);
                assert_eq!(
                    store.database.get(key).map(|bytes| bytes.to_vec()),
                    Some(value.clone())
                );
            }
        }
        assert_eq!(
            store
                .read_durable_frame(1)
                .expect("durable")
                .entity_contexts,
            contexts
        );
    }
    let mut reopened =
        NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("reopen");
    let recovered = reopened.recover().expect("recover");
    assert_eq!(recovered.wal_frames[0].entity_contexts, contexts);
    drop(reopened);
    cleanup(&path);
}

#[test]
fn native_recovery_rejects_a_missing_durable_context_row() {
    let path = temporary_path("entity-context-missing");
    cleanup(&path);
    let contexts = typescript_entity_context_rows();
    let missing_key = contexts
        .rows()
        .iter()
        .find(|row| row.kind() == EntityContextPayloadKind::PeerAssertions)
        .expect("assertion row")
        .key(1)
        .expect("row key");
    let mut store = NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("open");
    store
        .append_frame(frame_with_contexts(1, contexts))
        .expect("durable context frame");
    let mut corruption = WriteBatch::default();
    corruption.delete(&missing_key);
    store
        .database
        .write(corruption, true)
        .expect("simulate missing durable row");
    assert!(matches!(
        store.recover(),
        Err(NativeStorageError::EntityContext(
            EntityContextPayloadError::Missing {
                kind: "peerAssertions",
                ..
            }
        )),
    ));
    drop(store);
    cleanup(&path);
}

#[test]
fn runtime_frame_bytes_and_hash_match_the_typescript_canonical_golden() {
    let encoded = build_runtime_frame_commit(
        CanonicalRuntimeFrameDraft {
            height: 1,
            timestamp: 100,
            prev_frame_hash: [0; 32],
            replica_meta_digest: [0x11; 32],
            runtime_component_digests: vec![],
            materialized_state: false,
            certified_entities: None,
            runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
            runtime_machine_root: None,
            touched_entities: vec![],
            touched_accounts: vec![],
            touched_book_entities: vec![],
        },
        EntityContextPayloadRows::empty(),
        vec![],
        None,
    )
    .expect("canonical frame");
    assert_eq!(
        hex(&encoded.frame_hash),
        "5053074f16efeee0c151dfc5a4938455e508db8815c048c28adec4dbd7009c88",
    );
    let expected = decode_hex(concat!(
        "03d472409da6686569676874b16d6174657269616c697a65645374617465ad706f7374537461746548617368ad707265764672616d6548617368b17265706c6963614d657461446967657374ac72756e74696d65496e707574b272756e74696d654f7574707574436f756e74b472756e74696d654f757470757473446967657374a974696d657374616d70af746f75636865644163636f756e7473b3746f7563686564426f6f6b456e746974696573af746f7563686564456e746974696573a96672616d654861736801c2c72048d7c10592b50ad7fb4416d4789fbf58a708dfedab2c9ac9cbb7a0e17261f569e8",
        "c720480000000000000000000000000000000000000000000000000000000000000000c720481111111111111111111111111111111111111111111111111111111111111111d4724192ac656e74697479496e70757473aa72756e74696d65547873909000c7204856cc30822c85fae6a34ca5bd7047a22371f2bc0101275dc7240013b675347827cc64909090c720485053074f16efeee0c151dfc5a4938455e508db8815c048c28adec4dbd7009c88",
    ));
    assert_eq!(encoded.commit.frame_bytes, expected);
    let validated = validate_runtime_frame(&encoded.commit.frame_bytes).expect("validate");
    assert_eq!(validated.frame_hash, encoded.frame_hash);
}

#[test]
fn materialized_frame_has_one_state_hash_and_rejects_the_retired_duplicate() {
    let commit = frame(
        1,
        vec![],
        Some(CheckpointGraph {
            full: true,
            node_changes: vec![],
            runtime_machine_leaves: vec![],
        }),
    );
    let mut decoded = crate::decode_storage_payload(&commit.frame_bytes).expect("decode frame");
    let fields = decoded.as_object().expect("frame object");
    let canonical = fields
        .get("canonicalStateHash")
        .cloned()
        .expect("sole canonical state commitment");
    assert!(!fields.contains_key("runtimeStateHash"));

    let mut missing = decoded.clone();
    let missing_fields = missing.as_object_mut().expect("missing-root frame object");
    missing_fields.remove("canonicalStateHash");
    missing_fields.remove("canonicalEntityHashes");
    let missing = crate::transport::msgpack::encode_framed_runtime_frame(&missing)
        .expect("encode missing-root frame shape");
    assert!(matches!(
        validate_runtime_frame(&missing),
        Err(RuntimeFrameCodecError::MaterializedRootsRequired)
    ));

    // V1 is versionless: the retired duplicate is an unknown field, not a
    // compatibility alias. Reject it before restore can choose between roots.
    decoded
        .as_object_mut()
        .expect("retired-root frame object")
        .insert("runtimeStateHash".into(), canonical);
    let retired = crate::transport::msgpack::encode_framed_runtime_frame(&decoded)
        .expect("encode retired frame shape");
    assert!(matches!(
        validate_runtime_frame(&retired),
        Err(RuntimeFrameCodecError::Fields)
    ));
}

#[test]
fn a_misaligned_non_ascii_digest_is_rejected_without_a_panic() {
    let commit = canonical_only_frame(2);
    let mut frame = crate::decode_storage_payload(&commit.frame_bytes).expect("decode frame");
    // 64 bytes whose two-byte characters straddle every even offset.
    frame.as_object_mut().expect("frame object").insert(
        "prevFrameHash".into(),
        json!(format!("0xa{}b", "é".repeat(31))),
    );
    let invalid =
        crate::transport::msgpack::encode_framed_runtime_frame(&frame).expect("encode frame");
    assert!(matches!(
        validate_runtime_frame(&invalid),
        Err(RuntimeFrameCodecError::Field("prevFrameHash")),
    ));
}

#[test]
fn a_frame_names_every_digest_in_lower_case_before_it_is_stored() {
    let commit = canonical_only_frame(2);
    let frame = crate::decode_storage_payload(&commit.frame_bytes).expect("decode frame");
    let refused = |frame: &Value| {
        let bytes = crate::transport::msgpack::encode_framed_runtime_frame(frame).expect("encode");
        validate_runtime_frame(&bytes).expect_err("a second spelling must be refused")
    };
    let root = frame["canonicalStateHash"].as_str().unwrap();
    let mut upper = frame.clone();
    upper["canonicalStateHash"] = json!(format!("0x{}", root[2..].to_uppercase()));
    assert!(matches!(
        refused(&upper),
        RuntimeFrameCodecError::Field("canonicalStateHash")
    ));
    let (low, high) = (
        format!("0x{}", "ab".repeat(32)),
        format!("0x{}", "AB".repeat(32)),
    );
    for (entity_id, hash, field) in [
        (&high, &low, "canonicalEntityHashes.entityId"),
        (&low, &high, "canonicalEntityHashes.hash"),
        (&low, &"0x12".to_owned(), "canonicalEntityHashes.hash"),
    ] {
        let mut upper = frame.clone();
        upper["canonicalEntityHashes"] =
            json!([{ "entityId": entity_id, "hash": hash, "cellCount": 1 }]);
        assert!(matches!(refused(&upper), RuntimeFrameCodecError::Field(name) if name == field));
    }
    // The state root covers every field of every row.
    let mut other = frame.clone();
    other["canonicalEntityHashes"] = json!([{ "entityId": low, "hash": low, "cellCount": 1 }]);
    let certified = CanonicalRuntimeEntityHash {
        entity_id: [0xab; 32],
        hash: [0xab; 32],
        cell_count: 2,
    };
    let root = compute_canonical_runtime_state_hash(2, 2, &[certified]).unwrap();
    other["canonicalStateHash"] = json!(format!("0x{}", hex(&root)));
    assert!(matches!(refused(&other), RuntimeFrameCodecError::StateRoot));
    for (field, rows) in [
        ("touchedEntities", json!([""])),
        ("touchedBookEntities", Value::Null),
        ("touchedAccounts", Value::Null),
        ("touchedAccounts", json!([{ "entityId": low }])),
        (
            "touchedAccounts",
            json!([{ "entityId": low, "counterpartyId": 1 }]),
        ),
    ] {
        let mut broken = frame.clone();
        broken[field] = rows;
        assert!(matches!(refused(&broken), RuntimeFrameCodecError::Field(name) if name == field));
    }
    // What restore refuses is refused before it is stored.
    let row = json!({ "entityId": low, "hash": low, "cellCount": 1 });
    let short = json!({ "entityId": low, "hash": low });
    for rows in [Value::Null, json!([short]), json!([row, row])] {
        let mut broken = frame.clone();
        broken["canonicalEntityHashes"] = rows;
        assert!(matches!(
            refused(&broken),
            RuntimeFrameCodecError::Field(_) | RuntimeFrameCodecError::DuplicateEntity(_)
        ));
    }
}

#[test]
fn canonical_only_frame_has_no_checkpoint_graph_or_runtime_machine_root() {
    let commit = canonical_only_frame(2);
    assert!(commit.checkpoint.is_none());
    let decoded = crate::decode_storage_payload(&commit.frame_bytes).expect("decode frame");
    let fields = decoded.as_object().expect("frame object");
    assert_eq!(fields.get("materializedState"), Some(&Value::Bool(false)));
    assert!(fields.contains_key("canonicalStateHash"));
    assert!(!fields.contains_key("runtimeMachineRoot"));
    let validated = validate_runtime_frame(&commit.frame_bytes).expect("canonical-only frame");
    let empty = compute_canonical_runtime_state_hash(2, 2, &[]).unwrap();
    assert_eq!(validated.certified.map(|state| state.root), Some(empty));
    assert_eq!(validated.runtime_machine_root, None);

    let mut invalid = decoded;
    invalid.as_object_mut().expect("frame object").insert(
        "runtimeMachineRoot".into(),
        json!({"rootHash": format!("0x{}", "55".repeat(32)), "leafCount": 1}),
    );
    let invalid = crate::transport::msgpack::encode_framed_runtime_frame(&invalid)
        .expect("encode invalid graph root");
    assert!(matches!(
        validate_runtime_frame(&invalid),
        Err(RuntimeFrameCodecError::MachineRootMaterializedOnly),
    ));
}

#[test]
fn encoder_rejects_checkpoint_graph_fields_on_nonmaterialized_frames() {
    let draft = CanonicalRuntimeFrameDraft {
        height: 2,
        timestamp: 2,
        prev_frame_hash: [0; 32],
        replica_meta_digest: [0x11; 32],
        runtime_component_digests: vec![],
        materialized_state: false,
        certified_entities: Some(vec![]),
        runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
        runtime_machine_root: Some(RuntimeMachineGraphRoot {
            root_hash: [0x55; 32],
            leaf_count: 1,
        }),
        touched_entities: vec![],
        touched_accounts: vec![],
        touched_book_entities: vec![],
    };
    assert!(matches!(
        build_runtime_frame_commit(
            draft.clone(),
            EntityContextPayloadRows::empty(),
            vec![],
            None,
        ),
        Err(RuntimeFrameCodecError::MachineRootMaterializedOnly),
    ));

    let graphless = CanonicalRuntimeFrameDraft {
        runtime_machine_root: None,
        ..draft.clone()
    };
    assert!(matches!(
        build_runtime_frame_commit(
            graphless,
            EntityContextPayloadRows::empty(),
            vec![],
            Some(CheckpointGraph {
                full: false,
                node_changes: Vec::new(),
                runtime_machine_leaves: runtime_machine_fixture().1,
            }),
        ),
        Err(RuntimeFrameCodecError::CheckpointGraphMaterializedOnly),
    ));

    let materialized_without_graph = CanonicalRuntimeFrameDraft {
        materialized_state: true,
        runtime_machine_root: Some(RuntimeMachineGraphRoot {
            root_hash: [0x55; 32],
            leaf_count: 1,
        }),
        ..draft
    };
    assert!(matches!(
        build_runtime_frame_commit(
            materialized_without_graph,
            EntityContextPayloadRows::empty(),
            vec![],
            None,
        ),
        Err(RuntimeFrameCodecError::CheckpointGraphRequired),
    ));
}

#[test]
fn native_store_rejects_a_checkpoint_graph_on_a_canonical_only_frame() {
    let path = temporary_path("canonical-only-graph");
    cleanup(&path);
    let mut store = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            checkpoint_period_frames: 100,
            ..NativeStorageConfig::default()
        },
    )
    .expect("open");
    store
        .append_frame(frame(
            1,
            vec![],
            Some(CheckpointGraph {
                full: false,
                node_changes: Vec::new(),
                runtime_machine_leaves: runtime_machine_fixture().1,
            }),
        ))
        .expect("materialized genesis");
    let mut invalid = canonical_only_frame(2);
    invalid.checkpoint = Some(CheckpointGraph {
        full: false,
        node_changes: Vec::new(),
        runtime_machine_leaves: runtime_machine_fixture().1,
    });
    assert!(matches!(
        store.append_frame(invalid),
        Err(NativeStorageError::Checkpoint("non-materialized-graph")),
    ));
    assert_eq!(store.latest_height(), 1);
    drop(store);
    cleanup(&path);
}

#[test]
fn dropping_a_prepared_frame_cannot_publish_outputs() {
    let path = temporary_path("pre-fsync");
    cleanup(&path);
    {
        let store = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..NativeStorageConfig::default()
            },
        )
        .expect("open");
        let candidate = frame(1, vec![output("must-not-publish")], None);
        assert_eq!(store.latest_height(), 0);
        drop(candidate);
        drop(store);
    }
    let mut reopened =
        NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("reopen");
    assert_eq!(reopened.latest_height(), 0);
    assert_eq!(
        reopened.recover().expect("recover"),
        NativeRuntimeRecovery {
            checkpoint: None,
            wal_frames: vec![],
            pending_outbox: vec![],
        },
    );
    cleanup(&path);
}

#[test]
fn recovery_is_latest_path_checkpoint_plus_exact_wal_tail() {
    let path = temporary_path("recover");
    cleanup(&path);
    let mut account_meta_bytes = vec![0x17];
    account_meta_bytes.extend([1_u8; 32]);
    let account_meta = PathNodeKey::new(account_meta_bytes).expect("account checkpoint meta");
    let mut account_row_bytes = vec![0x18];
    account_row_bytes.extend([1_u8; 32]);
    account_row_bytes.extend([2_u8; 32]);
    let account_row = PathNodeKey::new(account_row_bytes).expect("account checkpoint row");
    let mut account_node_bytes = vec![0x19];
    account_node_bytes.extend([1_u8; 32]);
    account_node_bytes.extend([2_u8; 32]);
    account_node_bytes.extend([3_u8, 1_u8, 4_u8]);
    let account_node = PathNodeKey::new(account_node_bytes).expect("account checkpoint node");
    let first_outputs = vec![output("published-one")];
    let second_outputs = vec![output("published-two")];
    {
        let mut store = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..NativeStorageConfig::default()
            },
        )
        .expect("open");
        assert_eq!(store.retained_wal_bytes(), 0);
        let first = store
            .append_frame(frame(
                1,
                first_outputs.clone(),
                Some(CheckpointGraph {
                    full: true,
                    runtime_machine_leaves: Vec::new(),
                    node_changes: vec![
                        PathNodeChange {
                            key: account_meta.clone(),
                            value: Some(output("account-meta")),
                        },
                        PathNodeChange {
                            key: account_row.clone(),
                            value: Some(output("account-row")),
                        },
                        PathNodeChange {
                            key: account_node.clone(),
                            value: Some(output("account-node")),
                        },
                    ],
                }),
            ))
            .expect("durable checkpoint frame");
        let retained_after_first = store.retained_wal_bytes();
        assert!(retained_after_first > 0);
        assert_eq!(first.resident_outputs(), Some(first_outputs.as_slice()));
        assert_eq!(
            store.read_durable_outputs(&first).expect("published"),
            first_outputs,
        );
        store
            .append_frame(frame(2, second_outputs.clone(), None))
            .expect("durable tail frame");
        assert!(store.retained_wal_bytes() > retained_after_first);
    }
    let mut reopened = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            checkpoint_period_frames: 2,
            ..NativeStorageConfig::default()
        },
    )
    .expect("reopen");
    assert!(reopened.retained_wal_bytes() > 0);
    let recovered = reopened.recover().expect("recover");
    let checkpoint = recovered.checkpoint.expect("checkpoint");
    assert_eq!(checkpoint.height, 1);
    assert_eq!(
        checkpoint.path_nodes.get(account_meta.as_bytes()),
        Some(&output("account-meta"))
    );
    assert_eq!(
        checkpoint.path_nodes.get(account_row.as_bytes()),
        Some(&output("account-row"))
    );
    assert_eq!(
        checkpoint.path_nodes.get(account_node.as_bytes()),
        Some(&output("account-node"))
    );
    assert_eq!(checkpoint.runtime_machine_leaves.len(), 1);
    assert_eq!(recovered.wal_frames.len(), 1);
    assert_eq!(recovered.wal_frames[0].height, 2);
    assert_eq!(recovered.wal_frames[0].outputs, second_outputs);
    assert_eq!(recovered.pending_outbox.len(), 1);
    assert_eq!(recovered.pending_outbox[0].height, 2);
    assert_eq!(recovered.pending_outbox[0].outputs, second_outputs);
    // Historical bytes stay available for replay even after retirement.
    assert_eq!(
        reopened.read_durable_frame(1).unwrap().outputs,
        first_outputs
    );
    let resend = reopened.durable_outbox_for_resend().unwrap().unwrap();
    assert_eq!((resend.height(), resend.timestamp()), (2, 2));
    assert_eq!(resend.resident_outputs(), Some(second_outputs.as_slice()));
    drop(reopened);
    cleanup(&path);
}

#[test]
fn large_account_rows_use_canonical_chunks_and_overwrite_prunes_them() {
    let path = temporary_path("bounded-account-row");
    cleanup(&path);
    let mut key_bytes = vec![0x18];
    key_bytes.extend([1_u8; 32]);
    key_bytes.extend([2_u8; 32]);
    let key = PathNodeKey::new(key_bytes).expect("account row key");
    let large = output(&"z".repeat(10_000));
    let small = output("replacement");
    {
        let mut store = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 1,
                ..NativeStorageConfig::default()
            },
        )
        .expect("open");
        store
            .append_frame(frame(
                1,
                vec![],
                Some(CheckpointGraph {
                    full: true,
                    node_changes: vec![PathNodeChange {
                        key: key.clone(),
                        value: Some(large.clone()),
                    }],
                    runtime_machine_leaves: Vec::new(),
                }),
            ))
            .expect("large checkpoint");
        let physical = super::bounded::physical_rows(key.as_bytes(), &large).expect("physical");
        assert_eq!(physical.len(), 3);
        for (physical_key, expected) in &physical {
            assert_eq!(
                store.database.get(physical_key).map(|value| value.to_vec()),
                Some(expected.clone()),
            );
        }
        assert_eq!(
            store
                .current_checkpoint_path_nodes()
                .expect("logical rows")
                .get(key.as_bytes()),
            Some(&large),
        );
        store
            .append_frame(frame(
                2,
                vec![],
                Some(CheckpointGraph {
                    full: false,
                    node_changes: vec![PathNodeChange {
                        key: key.clone(),
                        value: Some(small.clone()),
                    }],
                    runtime_machine_leaves: Vec::new(),
                }),
            ))
            .expect("replacement checkpoint");
        assert_eq!(
            store
                .database
                .get(key.as_bytes())
                .map(|value| value.to_vec()),
            Some(small.clone()),
        );
        for (chunk_key, _) in physical.iter().skip(1) {
            assert!(store.database.get(chunk_key).is_none());
        }
    }
    let mut reopened = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            checkpoint_period_frames: 1,
            ..NativeStorageConfig::default()
        },
    )
    .expect("reopen");
    assert_eq!(
        reopened
            .recover()
            .expect("recover")
            .checkpoint
            .expect("checkpoint")
            .path_nodes
            .get(key.as_bytes()),
        Some(&small),
    );
    cleanup(&path);
}

#[test]
fn exact_checkpoint_import_installs_one_synced_head_without_fake_frames() {
    let path = temporary_path("checkpoint-import");
    cleanup(&path);
    let mut owner_key = vec![0x17];
    owner_key.extend([0x44; 32]);
    let output_rows = vec![output("imported-outbox")];
    let checkpoint_frame = frame(
        100,
        output_rows.clone(),
        Some(CheckpointGraph {
            full: true,
            node_changes: vec![PathNodeChange {
                key: PathNodeKey::new(owner_key).expect("owner path"),
                value: Some(output("imported-state")),
            }],
            runtime_machine_leaves: Vec::new(),
        }),
    );
    {
        let mut store = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..NativeStorageConfig::default()
            },
        )
        .expect("open");
        let durable = store
            .import_checkpoint(checkpoint_frame)
            .expect("atomic import");
        assert_eq!(durable.height(), 100);
        assert_eq!(store.latest_height(), 100);
        assert!(matches!(
            store.import_checkpoint(frame(200, vec![], None)),
            Err(NativeStorageError::CheckpointImportNotEmpty)
        ));
    }
    let mut reopened = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            checkpoint_period_frames: 100,
            ..NativeStorageConfig::default()
        },
    )
    .expect("reopen");
    assert_eq!(reopened.latest_height(), 100);
    let recovered = reopened.recover().expect("recover import");
    assert_eq!(recovered.checkpoint.expect("checkpoint").height, 100);
    assert_eq!(recovered.pending_outbox.len(), 1);
    assert_eq!(recovered.pending_outbox[0].outputs, output_rows);
    reopened
        .append_frame(frame(101, vec![], None))
        .expect("first post-import WAL frame");
    cleanup(&path);
}

#[test]
fn rejected_checkpoint_import_is_atomic_and_a_valid_retry_survives_reopen() {
    let path = temporary_path("checkpoint-import-atomic");
    cleanup(&path);
    let mut owner_key = vec![0x17];
    owner_key.extend([0x66; 32]);
    let valid = frame(
        100,
        vec![],
        Some(CheckpointGraph {
            full: true,
            node_changes: vec![PathNodeChange {
                key: PathNodeKey::new(owner_key.clone()).expect("owner path"),
                value: Some(output("state")),
            }],
            runtime_machine_leaves: Vec::new(),
        }),
    );
    let mut invalid = valid.clone();
    invalid
        .checkpoint
        .as_mut()
        .expect("checkpoint")
        .runtime_machine_leaves[0]
        .value_bytes = output("not-a-machine-node");
    {
        let mut store = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..NativeStorageConfig::default()
            },
        )
        .expect("open");
        assert!(store.import_checkpoint(invalid).is_err());
        assert_eq!(store.latest_height(), 0);
        assert_eq!(
            store.recover().expect("still empty"),
            NativeRuntimeRecovery {
                checkpoint: None,
                wal_frames: Vec::new(),
                pending_outbox: Vec::new(),
            }
        );
    }
    {
        let mut reopened = NativeRuntimeStore::open(
            &path,
            NativeStorageConfig {
                checkpoint_period_frames: 100,
                ..NativeStorageConfig::default()
            },
        )
        .expect("reopen empty");
        assert_eq!(reopened.latest_height(), 0);
        reopened.import_checkpoint(valid).expect("valid import");
    }
    let mut reopened = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            checkpoint_period_frames: 100,
            ..NativeStorageConfig::default()
        },
    )
    .expect("reopen durable");
    let recovered = reopened.recover().expect("recover valid import");
    assert_eq!(recovered.checkpoint.expect("checkpoint").height, 100);
    assert!(recovered.wal_frames.is_empty());
    cleanup(&path);
}

#[test]
fn account_checkpoint_meta_requires_the_exact_owner_path() {
    assert!(PathNodeKey::new([vec![0x17], vec![1_u8; 32]].concat()).is_ok());
    assert!(matches!(
        PathNodeKey::new([vec![0x17], vec![1_u8; 31]].concat()),
        Err(NativeStorageError::PathKey(_)),
    ));
    assert!(matches!(
        PathNodeKey::new([vec![0x17], vec![1_u8; 33]].concat()),
        Err(NativeStorageError::PathKey(_)),
    ));
}

/// A cut or misplaced key under a path tag is damage. It used to be skipped, so its node was lost.
#[test]
fn a_damaged_path_key_stops_the_read() {
    for key in [&[0x23][..], &[0x2d], &[0x2e]] {
        let path = temporary_path("path-key");
        cleanup(&path);
        let mut store =
            NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("open");
        assert!(store.path_node_rows().expect("healthy keys").is_empty());
        store.database.put(key, &[0xff]).expect("damaged row");
        match store.path_node_rows() {
            Err(NativeStorageError::PathKey(damaged)) => assert_eq!(damaged, key),
            other => panic!("{key:?}: {other:?}"),
        }
        drop(store);
        cleanup(&path);
    }
}

fn manifest(byte_length: usize, digest: String) -> Vec<u8> {
    let number = |value: usize| {
        CanonicalValue::Number(
            xln_rscore_protocol::CanonicalNumber::try_from_u64(value as u64).expect("safe"),
        )
    };
    let chunks = byte_length.div_ceil(super::bounded::CHUNK_PAYLOAD_BYTES);
    crate::encode_storage_payload(&CanonicalValue::Object(vec![
        ("kind".into(), CanonicalValue::String("boundedValue".into())),
        ("version".into(), number(1)),
        ("byteLength".into(), number(byte_length)),
        ("chunkCount".into(), number(chunks)),
        ("digest".into(), CanonicalValue::String(digest)),
    ]))
    .expect("manifest")
}

/// The reader reserves the length a manifest names, so a length no chunk key can index is damage.
#[test]
fn a_manifest_longer_than_its_chunk_keys_is_refused_before_it_is_read() {
    let largest = u32::MAX as usize * super::bounded::CHUNK_PAYLOAD_BYTES;
    let digest = format!("0x{}", "11".repeat(32));
    let length = |bytes| super::bounded::logical_length(&manifest(bytes, digest.clone()));
    assert_eq!(length(largest).expect("every chunk has a key"), largest);
    for bytes in [largest + 1, 9_000_000_000_000_000] {
        let refused = length(bytes).expect_err("no such chunk key").to_string();
        assert!(refused.contains("CHUNK_COUNT"), "{refused}");
    }
}

/// Parity: "a manifest digest has the one spelling that the writer uses" (bounded-value.test.ts).
#[test]
fn a_manifest_digest_has_one_spelling() {
    let length = |digest| super::bounded::logical_length(&manifest(20_000, digest));
    let digits = "ab".repeat(32);
    assert_eq!(length(format!("0x{digits}")).expect("written form"), 20_000);
    for digest in [format!("0x{}", digits.to_uppercase()), digits] {
        let refused = length(digest).expect_err("another spelling").to_string();
        assert!(refused.contains("DIGEST_FORMAT"), "{refused}");
    }
}

#[test]
fn missing_due_checkpoint_is_rejected_before_any_database_write() {
    let path = temporary_path("cadence");
    cleanup(&path);
    let mut store = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            checkpoint_period_frames: 2,
            ..NativeStorageConfig::default()
        },
    )
    .expect("open");
    store
        .append_frame(frame(1, vec![], None))
        .expect("frame one");
    assert!(matches!(
        store.append_frame(frame(2, vec![], None)),
        Err(NativeStorageError::CheckpointRequired(2)),
    ));
    assert_eq!(store.latest_height(), 1);
    drop(store);
    cleanup(&path);
}

#[test]
fn a_real_filesystem_sync_failure_poison_stops_publication_and_future_work() {
    let path = temporary_path("fsync-failure");
    let moved = path.with_extension("moved");
    cleanup(&path);
    cleanup(&moved);
    let mut store = NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("open");
    // The production DB remains real and writable through its open log fd, but
    // moving its directory makes the mandatory post-write directory fsync fail.
    std::fs::rename(&path, &moved).expect("move isolated database");
    assert!(matches!(
        store.append_frame(frame(1, vec![output("not-published")], None)),
        Err(NativeStorageError::Fsync(_)),
    ));
    assert!(matches!(store.recover(), Err(NativeStorageError::Poisoned)));
    assert!(matches!(
        store.append_frame(frame(1, vec![], None)),
        Err(NativeStorageError::Poisoned),
    ));
    drop(store);
    cleanup(&moved);
}

#[test]
fn storage_wall_decomposition_is_gated_and_does_not_change_wal_rows() {
    let path = temporary_path("profile-wall");
    cleanup(&path);
    let mut store = NativeRuntimeStore::open(
        &path,
        NativeStorageConfig {
            durable_fsync: false,
            ..NativeStorageConfig::default()
        },
    )
    .expect("open");
    let build = |height| {
        build_runtime_frame_commit(
            CanonicalRuntimeFrameDraft {
                height,
                timestamp: height,
                prev_frame_hash: [0; 32],
                replica_meta_digest: [0x11; 32],
                runtime_component_digests: vec![],
                materialized_state: false,
                certified_entities: None,
                runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
                runtime_machine_root: None,
                touched_entities: vec![],
                touched_accounts: vec![],
                touched_book_entities: vec![],
            },
            EntityContextPayloadRows::empty(),
            vec![],
            None,
        )
        .expect("encoded frame")
    };
    let first = build(1);
    let first_bytes = first.commit.frame_bytes.clone();
    let (_, disabled) = store
        .append_encoded_frame(first, false)
        .expect("unprofiled append");
    assert_eq!(disabled, NativeStorageTimings::default());
    assert_eq!(
        store
            .read_durable_frame(1)
            .expect("first frame")
            .frame_bytes,
        first_bytes,
    );

    let (_, profiled) = store
        .append_encoded_frame(build(2), true)
        .expect("profiled append");
    assert_eq!(profiled.directory_sync, std::time::Duration::ZERO);
    assert!(profiled.accounted() > std::time::Duration::ZERO);
    assert_eq!(
        profiled.accounted(),
        profiled.prepare_validate
            + profiled.batch_build
            + profiled.db_write_sync
            + profiled.directory_sync
            + profiled.post_commit,
    );
    drop(store);
    cleanup(&path);
}

#[test]
fn current_typescript_storage_schema_head_round_trip() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let output = Command::new("bun")
        .current_dir(&root)
        .args([
            "core/__tests__/fixtures/storage/native/schema-roundtrip.ts",
            "emit",
        ])
        .output()
        .expect("run current TS storage encoder");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fixture: Value = serde_json::from_slice(&output.stdout).unwrap();
    let current =
        super::codec::decode_head(&hex::decode(fixture["currentHead"].as_str().unwrap()).unwrap())
            .expect("accept current TS head");
    assert_eq!(current.schema_version, 12);
    let old =
        super::codec::decode_head(&hex::decode(fixture["oldHead"].as_str().unwrap()).unwrap())
            .expect_err("reject actual TS old-five head bytes");
    assert_eq!(old.to_string(), "RRS_STORAGE_HEAD:schemaVersion");
    let native = super::types::StorageHead::default();
    assert_eq!(native.schema_version, 12);
    let bytes = super::codec::encode_head(&native).expect("produce native current head");
    assert_eq!(super::codec::decode_head(&bytes).unwrap(), native);
    let mut child = Command::new("bun")
        .current_dir(&root)
        .args([
            "core/__tests__/fixtures/storage/native/schema-roundtrip.ts",
            "head",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run current TS head validator");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(hex::encode(bytes).as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        "TS_CURRENT_HEAD_ACCEPTED"
    );
}

/// A frame that restore refuses must be refused before it is written.
#[test]
fn a_frame_field_restore_refuses_is_refused_by_the_shared_decoder() {
    let contexts = typescript_entity_context_rows();
    let commit = frame_with_contexts(1, contexts);
    let frame = crate::decode_storage_payload(&commit.frame_bytes).expect("frame");
    let refused = |change: &dyn Fn(&mut Value)| {
        let mut value = frame.clone();
        change(&mut value);
        let fields = value.as_object_mut().expect("fields");
        fields.remove("frameHash");
        let (_, bytes) = crate::transport::msgpack::encode_and_hash_framed_runtime_frame(
            fields,
            "xln.storage.frame",
        )
        .expect("a frame with its own valid hash");
        validate_runtime_frame(&bytes).expect_err("restore refuses this frame")
    };
    let key = frame["entityContextRefs"]["value"][0][0].as_str().unwrap();
    let bare = key.rsplit_once(':').unwrap().0;
    for replica in [
        bare.to_owned(),
        format!("{bare}:0"),
        format!("{bare}:02"),
        format!("{bare}:+2"),
        format!("{bare}:9007199254740992"),
        format!("{key}:1"),
        key.replacen("0x11", "0X11", 1),
    ] {
        let error = refused(&|frame| frame["entityContextRefs"]["value"][0][0] = json!(replica));
        assert!(
            matches!(
                error,
                RuntimeFrameCodecError::EntityContext(EntityContextPayloadError::Replica(_))
            ),
            "{replica}: {error}"
        );
    }
    let error = refused(&|frame| {
        frame["entityContextRefs"]["value"][0][1] = json!(format!("0x{}", "AB".repeat(32)));
    });
    assert!(matches!(
        error,
        RuntimeFrameCodecError::EntityContext(EntityContextPayloadError::Value(_))
    ));
    let attempt = |height: u64, tx_count: u64, rejected_index: u64| {
        json!([{
            "entityId": format!("0x{}", "11".repeat(32)), "signerId": "s",
            "height": height, "txCount": tx_count, "rejectedIndex": rejected_index,
        }])
    };
    for (name, value) in [
        ("failedEntityProposals", Value::Null),
        ("failedEntityProposals", json!([{ "entityId": "0x11" }])),
        ("failedEntityProposals", attempt(0, 1, 0)),
        ("failedEntityProposals", attempt(1, 0, 0)),
        ("failedEntityProposals", attempt(1, 1, 1)),
        ("jInputs", Value::Null),
        ("timestamp", json!(-1)),
        ("queuedAt", json!("1")),
        ("unknown", json!([])),
    ] {
        let error = refused(&|frame| frame["runtimeInput"][name] = value.clone());
        assert!(
            matches!(error, RuntimeFrameCodecError::Field(_)),
            "{name}: {error}"
        );
    }
    assert!(matches!(
        refused(&|frame| frame["accountAuthorityCheckpoints"] = json!([])),
        RuntimeFrameCodecError::Fields
    ));
}

#[test]
fn a_context_manifest_belongs_to_the_exact_entity_height_of_its_key() {
    let rows = typescript_entity_context_rows();
    let moved = rows
        .rows()
        .iter()
        .map(|row| {
            let (proposer, _) = row.replica_id().rsplit_once(':').expect("height");
            EntityContextPayloadRow::new(
                format!("{proposer}:3"),
                row.kind(),
                row.index(),
                row.value().to_vec(),
            )
            .expect("row")
        })
        .collect();
    assert!(matches!(
        EntityContextPayloadRows::validate(moved),
        Err(EntityContextPayloadError::Value("manifest.header.height"))
    ));
}

/// Restore answers `STATE_OWNER_SET_OR_MANIFEST_MISSING` for these checkpoints.
#[test]
fn a_checkpoint_keeps_the_manifest_of_every_entity_that_it_certifies() {
    let (_, leaves) = runtime_machine_fixture();
    let checkpoint = |height: u64, full: bool, node_changes: Vec<PathNodeChange>| {
        let graph = PersistentRadixMap::empty()
            .updated(
                leaves[0].path_bytes.clone(),
                crate::decode_storage_payload(&leaves[0].value_bytes).unwrap(),
                Sha256::digest(&leaves[0].value_bytes).into(),
            )
            .unwrap();
        let certified = |owner: u8| CanonicalRuntimeEntityHash {
            entity_id: [owner; 32],
            hash: [0x22; 32],
            cell_count: 1,
        };
        build_runtime_frame_commit(
            CanonicalRuntimeFrameDraft {
                height,
                timestamp: height,
                prev_frame_hash: [0; 32],
                replica_meta_digest: [0x11; 32],
                runtime_component_digests: vec![],
                materialized_state: true,
                certified_entities: Some(vec![certified(0x11), certified(0x33)]),
                runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
                runtime_machine_root: Some(RuntimeMachineGraphRoot {
                    root_hash: graph.root_hash(),
                    leaf_count: 1,
                }),
                touched_entities: vec![],
                touched_accounts: vec![],
                touched_book_entities: vec![],
            },
            EntityContextPayloadRows::empty(),
            vec![],
            Some(CheckpointGraph {
                full,
                node_changes,
                runtime_machine_leaves: leaves.clone(),
            }),
        )
        .expect("frame")
        .commit
    };
    let row = |tag: u8, owner: u8, present: bool| PathNodeChange {
        key: PathNodeKey::new([vec![tag], vec![owner; 32]].concat()).unwrap(),
        value: present.then(|| output("row")),
    };
    let both = || vec![row(0x21, 0x11, true), row(0x21, 0x33, true)];
    let path = temporary_path("certified-entity-manifests");
    cleanup(&path);
    let mut store = NativeRuntimeStore::open(&path, NativeStorageConfig::default()).unwrap();
    let mut refused = |height, full, node_changes, code| {
        let error = store.append_frame(checkpoint(height, full, node_changes));
        assert!(matches!(error, Err(NativeStorageError::Checkpoint(found)) if found == code));
    };
    let missing = "certified-entity-without-manifest";
    for full in [true, false] {
        refused(1, full, vec![], missing);
        refused(
            1,
            full,
            vec![row(0x21, 0x11, true), row(0x17, 0x33, true)],
            missing,
        );
        let foreign = [both(), vec![row(0x17, 0x44, true)]].concat();
        refused(1, full, foreign, "state-row-of-uncertified-entity");
    }
    store.append_frame(checkpoint(1, true, both())).unwrap();
    store.append_frame(checkpoint(2, false, vec![])).unwrap();
    for (full, changes) in [(true, vec![]), (false, vec![row(0x21, 0x33, false)])] {
        assert!(matches!(
            store.append_frame(checkpoint(3, full, changes)),
            Err(NativeStorageError::Checkpoint(code)) if code == missing
        ));
    }
    drop(store);
    cleanup(&path);
}

fn dir_bytes(path: &std::path::Path) -> u64 {
    let mut total = 0_u64;
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            let meta = entry.metadata().expect("metadata");
            if meta.is_file() {
                total += meta.len();
            }
        }
    }
    total
}

#[test]
fn snappy_compresses_sstable_and_reads_uncompressed_db() {
    let path = temporary_path("snappy-blocks");
    cleanup(&path);
    let compressible = "xln-compressible-payload-".repeat(120);
    let raw_output = output(&compressible);
    let initial_count = 4_u64;
    // Seed an uncompressed (compressor = 0) database directly via rusty_leveldb.
    {
        let options = rusty_leveldb::Options {
            create_if_missing: true,
            compressor: 0,
            write_buffer_size: 4 * 1024 * 1024,
            ..rusty_leveldb::Options::default()
        };
        let mut db = rusty_leveldb::DB::open(&path, options).expect("open uncompressed db");
        let mut head = super::types::StorageHead::default();
        let mut prev_index = None;
        for height in 1..=initial_count {
            let f = encoded_frame(height, vec![raw_output.clone()], None).expect("frame");
            let planned = crate::storage::outbox_index::plan_output_rows(
                height,
                &f.commit.outputs,
                prev_index.as_ref(),
            )
            .expect("plan outputs");
            let mut batch = rusty_leveldb::WriteBatch::default();
            batch.put(&super::keys::frame_key(height), &f.commit.frame_bytes);
            batch.put(
                &crate::storage::outbox_index::output_index_key(height),
                &planned.index_row,
            );
            for pos in planned.stored {
                batch.put(
                    &crate::storage::outbox_index::output_body_key(&planned.index.refs[pos]),
                    &f.commit.outputs[pos],
                );
            }
            head.latest_height = height;
            batch.put(
                super::keys::KEY_HEAD,
                &super::codec::encode_head(&head).expect("head"),
            );
            db.write(batch, true).expect("write uncompressed");
            prev_index = Some(planned.index);
        }
        db.compact_range(&[], &[0xff])
            .expect("compact uncompressed");
    }
    // Reopen with Snappy enabled: old uncompressed blocks read cleanly, new data compresses.
    let cfg = NativeStorageConfig {
        checkpoint_period_frames: 500,
        ..NativeStorageConfig::default()
    };
    let mut store = NativeRuntimeStore::open(&path, cfg.clone()).expect("reopen with snappy");
    assert_eq!(store.head.latest_height, initial_count);
    assert_eq!(
        store
            .read_outputs_at(1)
            .expect("read old uncompressed frame"),
        vec![raw_output.clone()]
    );

    let mut logical_bytes = 0_u64;
    let total_frames = 200_u64;
    for height in (initial_count + 1)..=total_frames {
        let mut batch_outputs = Vec::new();
        for idx in 0..4_u32 {
            let body = output(&format!("{compressible}-{height}-{idx}"));
            logical_bytes += body.len() as u64;
            batch_outputs.push(body);
        }
        store
            .append_frame(frame(height, batch_outputs, None))
            .expect("append compressed frame");
    }
    store
        .database
        .compact_range(&[], &[0xff])
        .expect("compact snappy");
    let on_disk = dir_bytes(&path);
    drop(store);
    assert!(
        on_disk < logical_bytes / 2,
        "expected Snappy SSTable ({on_disk} B) < 50% of logical outputs ({logical_bytes} B)"
    );
    let mut reopened = NativeRuntimeStore::open(&path, cfg).expect("reopen after compact");
    assert_eq!(reopened.head.latest_height, total_frames);
    assert_eq!(
        reopened.read_outputs_at(1).expect("read frame 1"),
        vec![raw_output]
    );
    drop(reopened);
    cleanup(&path);
}

#[test]
fn incremental_checkpoint_skips_unchanged_runtime_machine_rows() {
    let path = temporary_path("incremental-machine-rows");
    cleanup(&path);
    let (_, leaves) = runtime_machine_fixture();
    let mut graph = PersistentRadixMap::empty();
    for leaf in &leaves {
        graph = graph
            .updated(
                leaf.path_bytes.clone(),
                crate::decode_storage_payload(&leaf.value_bytes).unwrap(),
                Sha256::digest(&leaf.value_bytes).into(),
            )
            .expect("insert");
    }
    let entity = |id: u8| PathNodeChange {
        key: PathNodeKey::new([&[0x21], [id; 32].as_slice()].concat()).unwrap(),
        value: Some(output("manifest")),
    };
    let certified = |id: u8| CanonicalRuntimeEntityHash {
        entity_id: [id; 32],
        hash: [0x22; 32],
        cell_count: 1,
    };
    let cp_frame = |height: u64, full: bool, node_changes: Vec<PathNodeChange>| {
        build_runtime_frame_commit(
            CanonicalRuntimeFrameDraft {
                height,
                timestamp: height,
                prev_frame_hash: [0; 32],
                replica_meta_digest: [0x11; 32],
                runtime_component_digests: vec![],
                materialized_state: true,
                certified_entities: Some(vec![certified(0x11)]),
                runtime_input: json!({"runtimeTxs": [], "entityInputs": []}),
                runtime_machine_root: Some(RuntimeMachineGraphRoot {
                    root_hash: graph.root_hash(),
                    leaf_count: leaves.len() as u64,
                }),
                touched_entities: vec![],
                touched_accounts: vec![],
                touched_book_entities: vec![],
            },
            EntityContextPayloadRows::empty(),
            vec![],
            Some(CheckpointGraph {
                full,
                node_changes,
                runtime_machine_leaves: leaves.clone(),
            }),
        )
        .expect("cp frame")
        .commit
    };
    let mut store =
        NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("open store");
    store
        .append_frame(cp_frame(1, true, vec![entity(0x11)]))
        .expect("commit h1");
    let keys_after_1 = store.runtime_machine_keys.clone().expect("keys cached");
    assert!(
        keys_after_1.values().all(|(_, digest)| digest.is_some()),
        "digests must be populated after first checkpoint"
    );

    // Direct batch verification: identical leaves emit zero puts/dels.
    let cp_same = CheckpointGraph {
        full: false,
        node_changes: vec![],
        runtime_machine_leaves: leaves.clone(),
    };
    let mut batch_same = WriteBatch::default();
    let next_same =
        super::store::put_runtime_machine_rows(&mut batch_same, &cp_same, &keys_after_1)
            .expect("put unchanged");
    assert_eq!(
        batch_same.count(),
        0,
        "unchanged leaves must skip all writes"
    );
    assert_eq!(next_same, keys_after_1);

    // Direct batch verification: same-length value with a single flipped byte emits a write.
    let mut mutated_leaves = leaves.clone();
    let last_idx = mutated_leaves[0].value_bytes.len() - 1;
    mutated_leaves[0].value_bytes[last_idx] ^= 0x01;
    assert_eq!(
        mutated_leaves[0].value_bytes.len(),
        leaves[0].value_bytes.len()
    );
    let cp_mut = CheckpointGraph {
        full: false,
        node_changes: vec![],
        runtime_machine_leaves: mutated_leaves.clone(),
    };
    let mut batch_mut = WriteBatch::default();
    let next_mut = super::store::put_runtime_machine_rows(&mut batch_mut, &cp_mut, &keys_after_1)
        .expect("put same-length mutation");
    assert!(batch_mut.count() > 0, "same-length mutation must write");
    assert_ne!(next_mut, keys_after_1);

    // Direct batch verification: removing a leaf emits a delete.
    let cp_del = CheckpointGraph {
        full: false,
        node_changes: vec![],
        runtime_machine_leaves: vec![],
    };
    let mut batch_del = WriteBatch::default();
    let next_del = super::store::put_runtime_machine_rows(&mut batch_del, &cp_del, &keys_after_1)
        .expect("put deletion");
    assert!(batch_del.count() > 0, "removed leaf must emit delete");
    assert!(next_del.is_empty());

    store
        .append_frame(cp_frame(2, false, vec![]))
        .expect("commit h2");
    assert_eq!(store.runtime_machine_keys.as_ref(), Some(&keys_after_1));
    let before_reopen = store.recover().expect("recover before reopen");
    drop(store);

    let mut reopened =
        NativeRuntimeStore::open(&path, NativeStorageConfig::default()).expect("reopen");
    let after_reopen = reopened.recover().expect("recover after reopen");
    assert_eq!(reopened.head.latest_materialized_height, 2);
    assert_eq!(
        after_reopen.checkpoint.as_ref().map(|c| c.state_root),
        before_reopen.checkpoint.as_ref().map(|c| c.state_root)
    );
    // First checkpoint after reopen starts with digest = None and refreshes hashes safely.
    reopened
        .append_frame(cp_frame(3, false, vec![]))
        .expect("commit h3");
    assert!(
        reopened
            .runtime_machine_keys
            .as_ref()
            .expect("keys refreshed")
            .values()
            .all(|(_, digest)| digest.is_some())
    );
    drop(reopened);
    cleanup(&path);
}
