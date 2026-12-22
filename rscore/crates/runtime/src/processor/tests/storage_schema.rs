use std::collections::BTreeMap;
use std::process::Command;

use super::{entity_key, processor_replica};
use crate::storage::STORAGE_SCHEMA_VERSION;

fn credit_rows(rows: &BTreeMap<Vec<u8>, Vec<u8>>) -> BTreeMap<Vec<u8>, Vec<u8>> {
    rows.iter()
        .filter(|(key, _)| key.first() == Some(&0x36) && matches!(key.get(33), Some(40..=42)))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

#[test]
fn current_typescript_storage_schema_round_trip() {
    let mut replica = processor_replica();
    let key = entity_key(&replica);
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let output = Command::new("bun")
        .current_dir(&root)
        .args([
            "core/__tests__/fixtures/storage/native/schema-roundtrip.ts",
            "emit",
            &format!("0x{}", hex::encode(key.entity_id)),
            &key.signer_id,
        ])
        .output()
        .expect("run production TypeScript storage encoder");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fixture: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("TS fixture JSON");
    let mut rows = fixture["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            (
                hex::decode(row[0].as_str().unwrap()).unwrap(),
                hex::decode(row[1].as_str().unwrap()).unwrap(),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let graph = crate::restore::hydrate_entity_graph(&rows)
        .expect("current TS Entity graph must hydrate in Rust");
    assert_eq!(graph.entity_id, key.entity_id);
    let pending_key = [vec![0x36], key.entity_id.to_vec(), vec![39]].concat();
    let pending_bytes = rows[&pending_key].clone();
    let original_credit = credit_rows(&rows);
    assert!(
        original_credit
            .keys()
            .any(|key| key[33] == 41 && key.len() == 38)
    );
    assert!(graph.credit.storage_fields().iter().all(Option::is_some));
    assert!(graph.carried_sections.iter().all(|s| !matches!(
        s.field.as_str(),
        "accountCreditPolicies" | "orderQuotePlacedAt" | "observedQuoteBooks"
    )));
    let mut tampered = rows.clone();
    tampered.get_mut(&pending_key).unwrap()[0] ^= 1;
    assert!(matches!(
        crate::restore::hydrate_entity_graph(&tampered),
        Err(error) if error.to_string() == "RRS_RESTORE_ENTITY_GRAPH:FIELD_INTEGRITY:39"
    ));
    let manifest_key = [vec![0x21], key.entity_id.to_vec()].concat();
    let mut obsolete = rows.clone();
    obsolete.insert(
        manifest_key.clone(),
        hex::decode(fixture["oldManifest"].as_str().unwrap()).unwrap(),
    );
    let error = match crate::restore::hydrate_entity_graph(&obsolete) {
        Err(error) => error,
        Ok(_) => panic!("old schema five manifest must fail before hydration"),
    };
    assert_eq!(
        error.to_string(),
        format!(
            "RRS_RESTORE_ENTITY_GRAPH:MANIFEST_VERSION:expected={STORAGE_SCHEMA_VERSION}:actual=Some(5)"
        )
    );

    let state = replica.state.e_replicas.get_mut(&key).unwrap();
    let snapshot = crate::restore::entity_snapshot_from_graph(
        &graph,
        state.entity.known_accounts.iter().cloned().collect(),
        state.accounts_root,
        None,
    )
    .expect("restore actual TS Entity fields");
    assert_eq!(
        snapshot.pending_self_continuations,
        BTreeMap::from([(format!("0x{}", "5f".repeat(32)), 2)])
    );
    assert!(
        !graph
            .carried_sections
            .iter()
            .any(|s| s.field == "pendingSelfContinuations")
    );
    state.entity = xln_rscore_entity_kernel::restore_entity_state(
        snapshot,
        state.accounts_root,
        state.entity.known_accounts.len(),
    )
    .expect("install restored Entity state");
    let capture = |state: &crate::RuntimeEntityState| {
        xln_rscore_entity_kernel::capture_entity_state(
            &state.entity,
            state.accounts_root,
            state.entity.known_accounts.len(),
        )
        .unwrap()
    };
    let captured = capture(state);
    assert_eq!(captured.credit, graph.credit);
    let live = replica.e_replicas.get_mut(&key).unwrap();
    live.entity_consensus.state.sections = graph.carried_sections.clone();
    let accounts = super::super::checkpoint_projection::prepare_account_checkpoint(
        &live.accounts.export_checkpoint().unwrap(),
        key.entity_id,
        live.protocol_fingerprint,
        &rows,
    )
    .expect("current Account checkpoint metadata");
    for row in accounts.changes {
        if let Some(value) = row.value {
            rows.insert(row.key.into_bytes(), value);
        }
    }
    let meta = crate::StorageReplicaMetaEntry {
        key: [
            vec![0x26],
            key.entity_id.to_vec(),
            vec![0; 12],
            hex::decode(&key.signer_id[2..]).unwrap(),
        ]
        .concat(),
        value: crate::transport::msgpack::encode_framed(&live.replica_metadata).unwrap(),
    };
    let write_checkpoint = |state: &crate::RuntimeEntityState,
                            rows: &mut BTreeMap<Vec<u8>, Vec<u8>>| {
        let projected = super::super::entity_checkpoint_projection::prepare_entity_checkpoint(
            state, live, &meta, rows,
        )
        .expect("project hydrated current Entity through production checkpoint writer");
        for row in projected.changes {
            match row.value {
                Some(value) => {
                    rows.insert(row.key.into_bytes(), value);
                }
                None => {
                    rows.remove(row.key.as_bytes());
                }
            }
        }
    };
    write_checkpoint(state, &mut rows);
    let projected_graph =
        crate::restore::hydrate_entity_graph(&rows).expect("rehydrate projected graph");
    assert_eq!(
        rows[&pending_key], pending_bytes,
        "exact TS continuation bytes"
    );
    assert_eq!(
        projected_graph.core["pendingSelfContinuations"],
        graph.core["pendingSelfContinuations"],
    );
    assert_eq!(credit_rows(&rows), original_credit, "exact TS credit bytes");
    assert_eq!(projected_graph.credit, captured.credit);
    assert_eq!(projected_graph.core["reserves"], graph.core["reserves"]);
    assert_eq!(projected_graph.core["profile"], graph.core["profile"]);
    assert_eq!(projected_graph.core["entityId"], graph.core["entityId"]);
    use std::io::Write;
    use std::process::Stdio;
    let mut child = Command::new("bun")
        .current_dir(&root)
        .args([
            "core/__tests__/fixtures/storage/native/schema-roundtrip.ts",
            "manifest",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run production TS manifest decoder");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(hex::encode(rows.get(&manifest_key).unwrap()).as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        "TS_CURRENT_MANIFEST_ACCEPTED"
    );

    // Compact a chunked field, remove the policy and quotes, then delete the last field.
    let times = crate::canonical_value_from_tagged_json(&serde_json::json!({
        "1/2": { "order-a": 97 }
    }))
    .unwrap();
    state.entity.credit =
        xln_rscore_entity_kernel::CreditState::from_storage(None, Some(&times), None).unwrap();
    let compact_captured = capture(state);
    assert_ne!(
        compact_captured.expected_owned_sections,
        captured.expected_owned_sections
    );
    assert!(
        !compact_captured
            .expected_owned_sections
            .iter()
            .any(|s| s.field == "accountCreditPolicies" || s.field == "observedQuoteBooks")
    );
    assert!(
        compact_captured
            .expected_owned_sections
            .iter()
            .any(|s| s.field == "orderQuotePlacedAt")
    );
    write_checkpoint(state, &mut rows);
    let compact = crate::restore::hydrate_entity_graph(&rows).unwrap();
    assert_eq!(compact.credit, state.entity.credit);
    let compact_rows = credit_rows(&rows);
    assert_eq!(compact_rows.len(), 1);
    assert!(compact_rows.contains_key(&[vec![0x36], key.entity_id.to_vec(), vec![41]].concat()));
    state.entity.credit = Default::default();
    let cleared_captured = capture(state);
    assert!(
        !cleared_captured
            .expected_owned_sections
            .iter()
            .any(|s| matches!(
                s.field.as_str(),
                "accountCreditPolicies" | "orderQuotePlacedAt" | "observedQuoteBooks"
            ))
    );

    // Reusing a prior field after the last consumption would restore spent authority.
    state.entity.pending_self_continuations.clear();
    write_checkpoint(state, &mut rows);
    assert!(!rows.contains_key(&pending_key));
    assert!(credit_rows(&rows).is_empty());
    let graph = crate::restore::hydrate_entity_graph(&rows).expect("rehydrate spent authority");
    assert!(graph.core.get("pendingSelfContinuations").is_none());
    assert_eq!(graph.credit.storage_fields(), [None, None, None]);
}
