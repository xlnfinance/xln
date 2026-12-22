//! Physical Account-checkpoint node keys.
//!
//! A digest authenticates a value; it never addresses storage. Branch rows
//! live at their logical Patricia prefix and leaf rows at their full protocol
//! key, so replacing or pruning a path cannot leave a content-addressed DAG.

use std::collections::BTreeMap;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde_json::{Map, Value};
use xln_rscore_protocol::{PersistentNodeRecord, PersistentRadixMap};

#[derive(Clone, Debug)]
pub(crate) struct RadixPhysicalRow {
    pub(crate) kind: u8,
    pub(crate) path: Vec<u8>,
    pub(crate) value: Value,
}

/// The J height that a 32-byte big-endian leaf key names.
pub(crate) fn height_from_key(key: &[u8]) -> Option<u64> {
    let (zeros, height) = key.split_at_checked(24)?;
    let height = u64::from_be_bytes(height.try_into().ok()?);
    zeros.iter().all(|byte| *byte == 0).then_some(height)
}

fn invalid(detail: impl Into<String>) -> String {
    format!("ACCOUNT_PATH_KEY:{}", detail.into())
}

pub(crate) fn unpack_radix16_path(encoded: &[u8]) -> Result<Vec<u8>, String> {
    let [high, low, packed @ ..] = encoded else {
        return Err(invalid("RADIX_PATH_TRUNCATED"));
    };
    let length = usize::from(u16::from_be_bytes([*high, *low]));
    let packed_length = length.div_ceil(2);
    if packed.len() != packed_length {
        return Err(invalid("RADIX_PATH_LENGTH"));
    }
    if length % 2 == 1 && packed.last().is_some_and(|byte| byte & 0x0f != 0) {
        return Err(invalid("RADIX_PATH_PADDING"));
    }
    let mut path = Vec::with_capacity(length);
    for index in 0..length {
        let byte = packed[index / 2];
        path.push(if index % 2 == 0 {
            byte >> 4
        } else {
            byte & 0x0f
        });
    }
    Ok(path)
}

pub(crate) fn pack_radix16_path(path: &[u8]) -> Result<Vec<u8>, String> {
    if path.iter().any(|slot| *slot > 0x0f) {
        return Err(invalid("RADIX_PATH_SLOT"));
    }
    let length = u16::try_from(path.len()).map_err(|_| invalid("RADIX_PATH_LENGTH"))?;
    let mut encoded = Vec::with_capacity(2 + path.len().div_ceil(2));
    encoded.extend_from_slice(&length.to_be_bytes());
    for pair in path.chunks(2) {
        encoded.push((pair[0] << 4) | pair.get(1).copied().unwrap_or(0));
    }
    Ok(encoded)
}

fn array<'a>(value: &'a Value, length: usize, path: &str) -> Result<&'a [Value], String> {
    value
        .as_array()
        .filter(|values| values.len() == length)
        .map(Vec::as_slice)
        .ok_or_else(|| invalid(format!("ARRAY:{path}:{length}")))
}

fn object<'a>(value: &'a Value, path: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| invalid(format!("OBJECT:{path}")))
}

fn bytes<const N: usize>(value: &Value, path: &str) -> Result<[u8; N], String> {
    variable_bytes(value, path)?
        .try_into()
        .map_err(|_| invalid(format!("BYTES_LENGTH:{path}:{N}")))
}

fn variable_bytes(value: &Value, path: &str) -> Result<Vec<u8>, String> {
    let value = object(value, path)?;
    if value.len() != 3
        || value.get("__xlnType").and_then(Value::as_str) != Some("TypedArray")
        || value.get("kind").and_then(Value::as_str) != Some("Uint8Array")
    {
        return Err(invalid(format!("BYTES:{path}")));
    }
    BASE64
        .decode(
            value
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid(format!("BYTES:{path}")))?,
        )
        .map_err(|_| invalid(format!("BYTES:{path}")))
}

fn integer(value: &Value, path: &str) -> Result<u64, String> {
    value
        .as_u64()
        .ok_or_else(|| invalid(format!("INTEGER:{path}")))
}

#[derive(Clone, Debug)]
struct ExpectedRadixChild {
    slot: u8,
    kind: u8,
    path: Vec<u8>,
}

fn child_rows(value: &Value) -> Result<Vec<ExpectedRadixChild>, String> {
    let values = value.as_array().ok_or_else(|| invalid("RADIX_CHILDREN"))?;
    values
        .iter()
        .map(|value| {
            let fields = array(value, 4, "radixChild")?;
            let slot = u8::try_from(integer(&fields[0], "radixChild.slot")?)
                .map_err(|_| invalid("RADIX_CHILD_SLOT"))?;
            let kind = u8::try_from(integer(&fields[1], "radixChild.kind")?)
                .map_err(|_| invalid("RADIX_CHILD_KIND"))?;
            if slot > 15 || !matches!(kind, 0 | 1) {
                return Err(invalid("RADIX_CHILD_DESCRIPTOR"));
            }
            let path = variable_bytes(&fields[2], "radixChild.path")?;
            let _: [u8; 32] = bytes(&fields[3], "radixChild.edgeHash")?;
            Ok(ExpectedRadixChild { slot, kind, path })
        })
        .collect()
}

/// Validate optional cached branch rows against the one canonical topology
/// rebuilt from logical leaf keys. Branch values never select restore state;
/// they are accepted only when they describe a real canonical branch.
pub(crate) fn restore_radix_leaf_rows(
    physical: Vec<RadixPhysicalRow>,
) -> Result<Vec<Value>, String> {
    let mut leaves = BTreeMap::<Vec<u8>, (Vec<u8>, Value)>::new();
    let mut branches = BTreeMap::<Vec<u8>, Vec<ExpectedRadixChild>>::new();
    for row in physical {
        match row.kind {
            0 => {
                let fields = array(&row.value, 3, "radixBranch")?;
                if fields[0].as_u64() != Some(0)
                    || variable_bytes(&fields[1], "radixBranch.path")? != row.path
                {
                    return Err(invalid("RADIX_BRANCH_KEY"));
                }
                if branches.insert(row.path, child_rows(&fields[2])?).is_some() {
                    return Err(invalid("RADIX_BRANCH_DUPLICATE"));
                }
            }
            1 => {
                let fields = array(&row.value, 4, "radixLeaf")?;
                if fields[0].as_u64() != Some(1) {
                    return Err(invalid("RADIX_LEAF_TAG"));
                }
                let logical_path = variable_bytes(&fields[1], "radixLeaf.path")?;
                let key = variable_bytes(&fields[2], "radixLeaf.key")?;
                if key.is_empty() || key != row.path {
                    return Err(invalid("RADIX_LEAF_KEY"));
                }
                if leaves.insert(key, (logical_path, row.value)).is_some() {
                    return Err(invalid("RADIX_LEAF_DUPLICATE"));
                }
            }
            kind => return Err(invalid(format!("RADIX_KIND:{kind}"))),
        }
    }

    let mut map = PersistentRadixMap::empty();
    for key in leaves.keys() {
        map = map
            .updated(key.clone(), (), [0_u8; 32])
            .map_err(|error| invalid(format!("RADIX_KEY:{error}")))?;
    }
    let mut expected_branches = BTreeMap::new();
    let mut expected_leaf_paths = BTreeMap::new();
    for record in map.node_records() {
        match record {
            PersistentNodeRecord::Branch { path, children } => {
                expected_branches.insert(
                    path,
                    children
                        .into_iter()
                        .map(|child| ExpectedRadixChild {
                            slot: child.slot,
                            kind: if child.kind == "branch" { 0 } else { 1 },
                            path: child.path,
                        })
                        .collect::<Vec<_>>(),
                );
            }
            PersistentNodeRecord::Leaf { path, key, .. } => {
                expected_leaf_paths.insert(key, path);
            }
        }
    }
    for (key, (stored_path, _)) in &leaves {
        if expected_leaf_paths.get(key) != Some(stored_path) {
            return Err(invalid("RADIX_LEAF_PATH"));
        }
    }
    for (path, children) in branches {
        let expected = expected_branches
            .get(&path)
            .ok_or_else(|| invalid("RADIX_BRANCH_ORPHAN"))?;
        if children.len() != expected.len()
            || children.iter().zip(expected).any(|(actual, expected)| {
                actual.slot != expected.slot
                    || actual.kind != expected.kind
                    || actual.path != expected.path
            })
        {
            return Err(invalid("RADIX_BRANCH_CHILDREN"));
        }
    }
    Ok(leaves.into_values().map(|(_, value)| value).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tagged(bytes: &[u8]) -> Value {
        Value::Object(Map::from_iter([
            ("__xlnType".into(), Value::String("TypedArray".into())),
            ("kind".into(), Value::String("Uint8Array".into())),
            ("value".into(), Value::String(BASE64.encode(bytes))),
        ]))
    }

    fn radix_leaf(key: &[u8], value: u8) -> RadixPhysicalRow {
        let path = key
            .iter()
            .flat_map(|byte| [byte >> 4, byte & 0x0f])
            .collect::<Vec<_>>();
        RadixPhysicalRow {
            kind: 1,
            path: key.to_vec(),
            value: Value::Array(vec![
                Value::Number(1_u64.into()),
                tagged(&path),
                tagged(key),
                Value::Number(u64::from(value).into()),
            ]),
        }
    }

    #[test]
    fn packed_radix_path_is_exact_and_rejects_padding() {
        assert_eq!(unpack_radix16_path(&[0, 3, 0x12, 0x30]), Ok(vec![1, 2, 3]));
        assert_eq!(pack_radix16_path(&[1, 2, 3]), Ok(vec![0, 3, 0x12, 0x30]));
        assert!(unpack_radix16_path(&[0, 3, 0x12, 0x31]).is_err());
        assert!(unpack_radix16_path(&[0, 4, 0x12]).is_err());
        assert!(pack_radix16_path(&[16]).is_err());
    }

    #[test]
    fn radix_restore_rejects_an_orphan_cached_branch() {
        let orphan = RadixPhysicalRow {
            kind: 0,
            path: vec![15],
            value: Value::Array(vec![
                Value::Number(0_u64.into()),
                tagged(&[15]),
                Value::Array(Vec::new()),
            ]),
        };
        let error = restore_radix_leaf_rows(vec![radix_leaf(&[0x12], 7), orphan])
            .expect_err("orphan branch must fail");
        assert!(error.contains("RADIX_BRANCH_ORPHAN"));
    }
}
