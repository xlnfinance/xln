//! The stored shape of a Patricia branch, written by the checkpoint projection
//! and rebuilt from the leaves by restore.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;
use xln_rscore_protocol::{
    PersistentChildRecord, PersistentNodeRecord, PersistentRadixMap, pack_path16,
};

use crate::decode_storage_payload;

pub(crate) fn radix_branch_value(children: &[PersistentChildRecord]) -> Value {
    let child = |child: &PersistentChildRecord| {
        Value::Object(Map::from_iter([
            ("slot".into(), Value::from(child.slot)),
            ("kind".into(), Value::from(child.kind)),
            ("path".into(), Value::from(child.path.clone())),
            ("edgeHash".into(), Value::from(hex(&child.edge_hash))),
        ]))
    };
    let children = children.iter().map(child).collect();
    Value::Object(Map::from_iter([(
        "children".into(),
        Value::Array(children),
    )]))
}

/// Every branch stored under `prefix` must equal the one rebuilt from the
/// leaves, and no other row may stand there. Adds the rows it read to `used`.
pub(crate) fn verify_radix_branches<V: Clone>(
    rows: &BTreeMap<Vec<u8>, Vec<u8>>,
    prefix: &[u8],
    tree: &PersistentRadixMap<V>,
    used: &mut BTreeSet<Vec<u8>>,
) -> Result<(), String> {
    let mut expected = BTreeSet::new();
    for record in tree.node_records() {
        let PersistentNodeRecord::Branch { path, children } = record else {
            continue;
        };
        let packed = pack_path16(&path).map_err(|error| format!("BRANCH_PATH:{error}"))?;
        let key = [prefix, &packed].concat();
        let stored = rows.get(&key).ok_or("BRANCH_MISSING")?;
        let stored = decode_storage_payload(stored)
            .map_err(|error| format!("BRANCH_VALUE:{}:{error}", hex(&key)))?;
        if stored != radix_branch_value(&children) {
            return Err(format!("BRANCH_VALUE:{}", hex(&key)));
        }
        expected.insert(key);
    }
    let stored = rows
        .range(prefix.to_vec()..)
        .take_while(|(key, _)| key.starts_with(prefix))
        .map(|(key, _)| key);
    if !stored.eq(expected.iter()) {
        return Err(format!("BRANCH_SET:{}", hex(prefix)));
    }
    used.append(&mut expected);
    Ok(())
}
