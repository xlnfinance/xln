use sha2::{Digest as _, Sha256};
use xln_rscore_protocol::CanonicalValue;

use crate::storage::native::{
    MAX_PHYSICAL_VALUE_BYTES, PathNodeChange, PathNodeKey, logical_length, owner_manifest,
    physical_keys_for_length, physical_rows, validate_checkpoint_rows,
};

#[test]
fn entity_checkpoint_chunks_require_one_complete_authenticated_value() {
    let row = |key, value| PathNodeChange {
        key: PathNodeKey::new(key).expect("path node key"),
        value: Some(value),
    };
    let owner = [0x42; 32];
    let field = [vec![0x36], owner.to_vec(), vec![1]].concat();
    let bytes =
        crate::encode_storage_payload(&CanonicalValue::String("a".repeat(10_010))).expect("encode");
    let manifest = serde_json::json!({
        "schemaVersion": crate::storage::STORAGE_SCHEMA_VERSION,
        "trees": [],
        "fields": [{
            "tag": 1, "chunkCount": 2, "byteLength": bytes.len(),
            "valueHash": format!("0x{:x}", Sha256::digest(&bytes)),
        }],
    });
    let canonical = crate::canonical_value_from_tagged_json(&manifest).expect("canonical manifest");
    let mut rows = vec![row(
        [vec![0x21], owner.to_vec()].concat(),
        crate::encode_storage_payload(&canonical).expect("encode manifest"),
    )];
    let chunk = |index: u32, bytes: &[u8]| {
        row(
            [field.as_slice(), &index.to_be_bytes()].concat(),
            bytes.to_vec(),
        )
    };
    rows.push(chunk(0, &bytes[..9_999]));
    assert!(validate_checkpoint_rows(&rows).is_err());
    rows.push(chunk(1, &bytes[9_999..]));
    validate_checkpoint_rows(&rows).expect("valid chunks");
    rows.push(chunk(2, &[1]));
    assert!(validate_checkpoint_rows(&rows).is_err());
    rows.pop();
    rows[2].value.as_mut().expect("chunk value")[0] ^= 1;
    assert!(validate_checkpoint_rows(&rows).is_err());
    rows[1] = chunk(0, &bytes[..9_998]);
    rows[2] = chunk(1, &bytes[9_998..]);
    assert!(validate_checkpoint_rows(&rows).is_err());
}

#[test]
fn only_indexed_fields_treat_short_chunk_tails_as_raw_bytes() {
    let tail = [0x03, 0xd9, 101];
    for (tag, length) in [(0x24, 70), (0x36, 38)] {
        let mut key = vec![1; length];
        key[0] = tag;
        key[length - 4..].copy_from_slice(&1_u32.to_be_bytes());
        assert_eq!(owner_manifest(&key, &tail).expect("field chunk"), None);
        assert!(owner_manifest(&key[..length - 4], &tail).is_err());
        key[length - 5] = 0;
        assert!(owner_manifest(&key, &tail).is_err());
    }
    assert!(owner_manifest(&[0x18; 65], &tail).is_err());
}

#[test]
fn manifest_bytes_match_the_typescript_golden() {
    let mut owner = vec![0x18];
    owner.extend_from_slice(&[0; 64]);
    let rows = physical_rows(&owner, &vec![0x5a; 10_000]).expect("rows");
    assert_eq!(rows.len(), 3);
    let manifest = owner_manifest(&owner, &rows[0].1).expect("owner");
    assert_eq!(manifest.expect("manifest").chunk_count, 2);
    assert_eq!(
        hex(&rows[0].1),
        "03d4724095aa627974654c656e677468aa6368756e6b436f756e74a6646967657374a46b696e64a776657273696f6ecd271002c720482fa3eb87256b150eb851e6eb6e679eafb0151f8944f5e16e9cac6a67d424a67fac626f756e64656456616c756501",
    );
    assert_eq!(rows[1].1.len(), 9_000);
    assert_eq!(rows[2].1.len(), 1_000);
}

#[test]
fn resident_logical_value_derives_the_same_physical_keys_as_encoding() {
    let mut owner = vec![0x18];
    owner.extend_from_slice(&[0x42; 64]);
    for value in [vec![0x5a; 99], vec![0x5a; 10_000], vec![0x5a; 27_001]] {
        let mut encoded = physical_rows(&owner, &value)
            .expect("physical rows")
            .into_iter()
            .map(|(key, _)| key)
            .collect::<Vec<_>>();
        let mut resident = physical_keys_for_length(&owner, value.len()).expect("resident keys");
        encoded.sort();
        resident.sort();
        assert_eq!(resident, encoded);
    }
}

#[test]
fn context_and_machine_rows_under_ten_kilobytes_stay_one_exact_row() {
    let context_owner = [
        vec![0x14],
        7_u64.to_be_bytes().to_vec(),
        vec![0, 1, b'x', 1, 0, 0, 0, 0],
    ]
    .concat();
    let machine_owner = vec![0x16, 0x03, 0x90];
    for owner in [context_owner, machine_owner] {
        for value in [vec![0x5a; 1], vec![0x5a; MAX_PHYSICAL_VALUE_BYTES - 1]] {
            assert_eq!(
                physical_rows(&owner, &value).expect("rows"),
                vec![(owner.clone(), value.clone())],
            );
            assert_eq!(
                physical_keys_for_length(&owner, value.len()).expect("keys"),
                vec![owner.clone()]
            );
        }
        let large = vec![0x5a; MAX_PHYSICAL_VALUE_BYTES];
        let rows = physical_rows(&owner, &large).expect("rows");
        assert_eq!(rows.len(), 3);
        assert_eq!(
            logical_length(&rows[0].1).expect("manifest length"),
            large.len()
        );
        assert_eq!(logical_length(&large[..9_999]).expect("raw length"), 9_999);
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
