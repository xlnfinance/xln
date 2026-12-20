//! Runtime outbox rows, as in TS `wal/outbox-payload.ts`.
//!
//! A frame commits its ordered outbox by count and digest. Each output body
//! is stored once, at the height that first wrote it and its position in that
//! frame's outbox. Each frame stores an ordered index of body references, so
//! the outbox of every retained height reads as it stood, including outputs
//! delivered later. A reference carries the body hash only so the next frame
//! can tell a carried output from a new one; no row is keyed by a hash.

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde_json::{Map, Value};
use sha2::{Digest as _, Sha256};

use crate::decode_storage_payload;
use crate::transport::msgpack::encode_framed;

pub(crate) const KEY_RUNTIME_OUTPUT_INDEX: u8 = 0x13;
pub(crate) const KEY_RUNTIME_OUTPUT_BODY: u8 = 0x1a;
/// A frame at a multiple of this height stores every reference, so a read
/// follows fewer deltas.
const OUTPUT_INDEX_FULL_PERIOD: u64 = 32;
const HASH_BYTES: usize = 32;
const REF_BYTES: usize = 8 + 4 + HASH_BYTES;

/// Detail of a malformed or incomplete index; each owner prefixes its code.
#[derive(Debug)]
pub(crate) struct OutputIndexError(pub String);

fn invalid(height: u64, detail: impl std::fmt::Display) -> OutputIndexError {
    OutputIndexError(format!("INVALID:{height}:{detail}"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct OutputRef {
    pub stored_height: u64,
    /// Position in the outbox of the frame at `stored_height`.
    pub position: u32,
    pub hash: [u8; HASH_BYTES],
}

/// The ordered outbox of one frame as references to stored bodies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OutputIndex {
    pub height: u64,
    pub refs: Vec<OutputRef>,
}

enum IndexOp {
    /// References `start..start + length` of the frame directly below.
    Copy { start: usize, length: usize },
    /// The hash of a body stored at this height, at its place in this list.
    Store([u8; HASH_BYTES]),
}

enum IndexRow {
    Full(Vec<OutputRef>),
    Delta(Vec<IndexOp>),
}

pub(crate) fn output_index_key(height: u64) -> [u8; 9] {
    let mut key = [0_u8; 9];
    key[0] = KEY_RUNTIME_OUTPUT_INDEX;
    key[1..].copy_from_slice(&height.to_be_bytes());
    key
}

pub(crate) fn output_body_key(reference: &OutputRef) -> [u8; 13] {
    let mut key = [0_u8; 13];
    key[0] = KEY_RUNTIME_OUTPUT_BODY;
    key[1..9].copy_from_slice(&reference.stored_height.to_be_bytes());
    key[9..].copy_from_slice(&reference.position.to_be_bytes());
    key
}

fn typed_bytes(bytes: &[u8]) -> Value {
    Value::Object(Map::from_iter([
        ("__xlnType".into(), Value::String("TypedArray".into())),
        ("kind".into(), Value::String("Uint8Array".into())),
        ("value".into(), Value::String(BASE64.encode(bytes))),
    ]))
}

fn bytes_of(value: &Value) -> Option<Vec<u8>> {
    let object = value.as_object()?;
    if object.len() != 3
        || object.get("__xlnType")?.as_str()? != "TypedArray"
        || object.get("kind")?.as_str()? != "Uint8Array"
    {
        return None;
    }
    BASE64.decode(object.get("value")?.as_str()?).ok()
}

fn encode_row(row: &Value, height: u64) -> Result<Vec<u8>, OutputIndexError> {
    encode_framed(row).map_err(|error| invalid(height, error))
}

fn encode_full_row(index: &OutputIndex) -> Result<Vec<u8>, OutputIndexError> {
    let mut refs = Vec::with_capacity(index.refs.len().saturating_mul(REF_BYTES));
    for reference in &index.refs {
        refs.extend_from_slice(&reference.stored_height.to_be_bytes());
        refs.extend_from_slice(&reference.position.to_be_bytes());
        refs.extend_from_slice(&reference.hash);
    }
    encode_row(
        &Value::Object(Map::from_iter([("refs".into(), typed_bytes(&refs))])),
        index.height,
    )
}

fn encode_delta_row(ops: &[IndexOp], height: u64) -> Result<Vec<u8>, OutputIndexError> {
    let ops = ops
        .iter()
        .map(|op| match op {
            IndexOp::Copy { start, length } => Value::Array(vec![
                Value::Number((*start as u64).into()),
                Value::Number((*length as u64).into()),
            ]),
            IndexOp::Store(hash) => typed_bytes(hash),
        })
        .collect();
    encode_row(
        &Value::Object(Map::from_iter([("ops".into(), Value::Array(ops))])),
        height,
    )
}

fn decode_row(bytes: &[u8], height: u64) -> Result<IndexRow, OutputIndexError> {
    let value = decode_storage_payload(bytes).map_err(|error| invalid(height, error))?;
    let object = value
        .as_object()
        .filter(|object| object.len() == 1)
        .ok_or_else(|| invalid(height, "fields"))?;
    if let Some(refs) = object.get("refs") {
        let refs = bytes_of(refs)
            .filter(|refs| refs.len() % REF_BYTES == 0)
            .ok_or_else(|| invalid(height, "refs"))?;
        return refs
            .chunks_exact(REF_BYTES)
            .enumerate()
            .map(|(at, chunk)| {
                let (stored, rest) = chunk.split_at(8);
                let (position, hash) = rest.split_at(4);
                let stored_height = u64::from_be_bytes(stored.try_into().expect("8 bytes"));
                if stored_height == 0 || stored_height > height {
                    return Err(invalid(height, format!("storedHeight:{at}")));
                }
                Ok(OutputRef {
                    stored_height,
                    position: u32::from_be_bytes(position.try_into().expect("4 bytes")),
                    hash: hash.try_into().expect("32 bytes"),
                })
            })
            .collect::<Result<Vec<_>, _>>()
            .map(IndexRow::Full);
    }
    object
        .get("ops")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(height, "ops"))?
        .iter()
        .enumerate()
        .map(|(position, op)| {
            if let Some([start, length]) = op.as_array().map(Vec::as_slice) {
                let number = |value: &Value| value.as_u64().and_then(|n| usize::try_from(n).ok());
                return match (number(start), number(length)) {
                    (Some(start), Some(length)) if length > 0 => {
                        Ok(IndexOp::Copy { start, length })
                    }
                    _ => Err(invalid(height, format!("copy:{position}"))),
                };
            }
            bytes_of(op)
                .and_then(|hash| <[u8; HASH_BYTES]>::try_from(hash).ok())
                .map(IndexOp::Store)
                .ok_or_else(|| invalid(height, format!("op:{position}")))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(IndexRow::Delta)
}

fn apply_ops(
    previous: &[OutputRef],
    ops: &[IndexOp],
    height: u64,
) -> Result<Vec<OutputRef>, OutputIndexError> {
    let mut refs = Vec::<OutputRef>::new();
    for op in ops {
        let run = match op {
            IndexOp::Store(_) => 1,
            IndexOp::Copy { length, .. } => *length,
        };
        // The digest and a reference encode positions as u32.
        let position = u32::try_from(refs.len())
            .ok()
            .filter(|_| u32::try_from(refs.len().saturating_add(run)).is_ok())
            .ok_or_else(|| invalid(height, "count"))?;
        match op {
            IndexOp::Store(hash) => refs.push(OutputRef {
                stored_height: height,
                position,
                hash: *hash,
            }),
            IndexOp::Copy { start, length } => refs.extend_from_slice(
                start
                    .checked_add(*length)
                    .and_then(|end| previous.get(*start..end))
                    .ok_or_else(|| invalid(height, format!("copy-range:{start}:{length}")))?,
            ),
        }
    }
    Ok(refs)
}

/// Logical bytes stored under one owner key, or `None` when it is absent.
pub(crate) type RowFetch<'a, E> = dyn FnMut(&[u8]) -> Result<Option<Vec<u8>>, E> + 'a;

/// The index of `height`, or `None` when the frame has none in this store.
/// `fetch` returns the logical bytes of one owner key. `known` may be any
/// index already read from the same store; a sequential reader passes the
/// previous height and skips the walk back to a full row.
pub(crate) fn read_output_index<E: From<OutputIndexError>>(
    fetch: &mut RowFetch<'_, E>,
    height: u64,
    known: Option<&OutputIndex>,
) -> Result<Option<OutputIndex>, E> {
    let mut deltas = Vec::new();
    let mut at = height;
    let mut refs = loop {
        if let Some(known) = known.filter(|known| known.height == at) {
            break known.refs.clone();
        }
        let row = if at == 0 {
            None
        } else {
            fetch(&output_index_key(at))?
        };
        let Some(row) = row else {
            if at == height {
                return Ok(None);
            }
            return Err(OutputIndexError(format!("PARENT_MISSING:{height}:{at}")).into());
        };
        match decode_row(&row, at)? {
            IndexRow::Full(refs) => break refs,
            IndexRow::Delta(ops) => {
                if deltas.len() as u64 >= OUTPUT_INDEX_FULL_PERIOD {
                    return Err(OutputIndexError(format!("CHAIN_MAX:{height}")).into());
                }
                deltas.push((at, ops));
                at -= 1;
            }
        }
    };
    for (at, ops) in deltas.iter().rev() {
        refs = apply_ops(&refs, ops, *at)?;
    }
    Ok(Some(OutputIndex { height, refs }))
}

/// Rows one frame adds: its index and the bodies its parent does not hold.
pub(crate) struct PlannedOutputRows {
    pub index: OutputIndex,
    pub index_row: Vec<u8>,
    /// Positions in the frame's outputs whose bodies are stored at this height.
    pub stored: Vec<usize>,
}

/// `previous` is the index of the frame directly below, read from the same
/// store. Without it every body is stored at this height.
pub(crate) fn plan_output_rows(
    height: u64,
    outputs: &[Vec<u8>],
    previous: Option<&OutputIndex>,
) -> Result<PlannedOutputRows, OutputIndexError> {
    if previous.is_some_and(|previous| previous.height.checked_add(1) != Some(height)) {
        return Err(OutputIndexError(format!("PARENT_INVALID:{height}")));
    }
    let parent = previous.map_or(&[][..], |previous| previous.refs.as_slice());
    let mut positions = std::collections::HashMap::with_capacity(parent.len());
    for (position, reference) in parent.iter().enumerate() {
        positions.entry(reference.hash).or_insert(position);
    }
    let mut ops = Vec::<IndexOp>::new();
    let mut stored = Vec::new();
    for (position, output) in outputs.iter().enumerate() {
        let hash: [u8; HASH_BYTES] = Sha256::digest(output).into();
        match (positions.get(&hash), ops.last_mut()) {
            (Some(&at), Some(IndexOp::Copy { start, length })) if *start + *length == at => {
                *length += 1;
            }
            (Some(&at), _) => ops.push(IndexOp::Copy {
                start: at,
                length: 1,
            }),
            (None, _) => {
                stored.push(position);
                ops.push(IndexOp::Store(hash));
            }
        }
    }
    let index = OutputIndex {
        height,
        refs: apply_ops(parent, &ops, height)?,
    };
    let index_row = if previous.is_some() && !height.is_multiple_of(OUTPUT_INDEX_FULL_PERIOD) {
        encode_delta_row(&ops, height)?
    } else {
        encode_full_row(&index)?
    };
    Ok(PlannedOutputRows {
        index,
        index_row,
        stored,
    })
}

/// The index and body rows of a frame that has no parent in the store.
#[cfg(test)]
pub(crate) fn first_frame_output_rows(height: u64, outputs: &[Vec<u8>]) -> Vec<(Vec<u8>, Vec<u8>)> {
    let planned = plan_output_rows(height, outputs, None).expect("outbox rows");
    let mut rows = vec![(output_index_key(height).to_vec(), planned.index_row)];
    for position in planned.stored {
        rows.push((
            output_body_key(&planned.index.refs[position]).to_vec(),
            outputs[position].clone(),
        ));
    }
    rows
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    fn body(tag: &str) -> Vec<u8> {
        encode_framed(&serde_json::json!({ "debugTag": tag })).expect("body")
    }

    #[test]
    fn every_height_reads_as_it_stood_while_each_body_is_written_once() {
        let mut history: Vec<Vec<String>> = [
            vec!["a"],
            vec!["a", "b"],
            vec!["a", "b", "c"],
            vec!["a", "c"],
            vec!["c", "a", "d"],
            vec![],
            vec!["a"],
        ]
        .into_iter()
        .map(|tags| tags.into_iter().map(str::to_owned).collect())
        .collect();
        for height in history.len() as u64 + 1..=OUTPUT_INDEX_FULL_PERIOD * 2 + 3 {
            let mut next: Vec<String> = history.last().expect("previous").clone();
            next.drain(..next.len().saturating_sub(3));
            next.push(format!("n{height}"));
            history.push(next);
        }
        let mut rows = BTreeMap::<Vec<u8>, Vec<u8>>::new();
        let mut parent: Option<OutputIndex> = None;
        for (offset, tags) in history.iter().enumerate() {
            let height = offset as u64 + 1;
            let outputs: Vec<Vec<u8>> = tags.iter().map(|tag| body(tag)).collect();
            let planned = plan_output_rows(height, &outputs, parent.as_ref()).expect("plan");
            let carried = offset.checked_sub(1).map_or(&[][..], |at| &history[at][..]);
            assert_eq!(
                planned.stored.len(),
                tags.iter().filter(|tag| !carried.contains(tag)).count()
            );
            assert!(
                rows.insert(output_index_key(height).to_vec(), planned.index_row)
                    .is_none()
            );
            for position in planned.stored {
                let key = output_body_key(&planned.index.refs[position]).to_vec();
                assert!(rows.insert(key, outputs[position].clone()).is_none());
            }
            parent = Some(planned.index);
        }
        let mut fetch = |key: &[u8]| -> Result<Option<Vec<u8>>, OutputIndexError> {
            Ok(rows.get(key).cloned())
        };
        for (offset, tags) in history.iter().enumerate() {
            let index = read_output_index(&mut fetch, offset as u64 + 1, None)
                .expect("read")
                .expect("index");
            let restored: Vec<Vec<u8>> = index
                .refs
                .iter()
                .map(|reference| rows[&output_body_key(reference).to_vec()].clone())
                .collect();
            assert_eq!(
                restored,
                tags.iter().map(|tag| body(tag)).collect::<Vec<_>>()
            );
        }
        // "a" left at height 6 and came back at 7: the later copy is its own body.
        let returned = read_output_index(&mut fetch, 7, None)
            .expect("read")
            .expect("index");
        assert_eq!(returned.refs[0].stored_height, 7);
        assert!(
            read_output_index(&mut fetch, history.len() as u64 + 1, None)
                .expect("read")
                .is_none()
        );
    }

    /// TS pins the same bytes in `outbox-payload.test.ts`.
    #[test]
    fn index_rows_match_the_cross_engine_vector() {
        let body = |tag: u8| {
            let mut bytes = hex::decode("03d4724094a86465627567546167a8656e746974794964a9656e74697479547873a87369676e65724964a1").expect("hex");
            bytes.push(tag);
            bytes.extend(
                hex::decode(format!(
                    "c72048{}90c71448{}",
                    "11".repeat(32),
                    "22".repeat(20)
                ))
                .expect("hex"),
            );
            bytes
        };
        let (a, b, c) = (body(b'a'), body(b'b'), body(b'c'));
        let hash = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
        let first = plan_output_rows(1, &[a.clone(), b.clone()], None).expect("first");
        let second = plan_output_rows(2, &[b.clone(), c.clone(), a.clone()], Some(&first.index))
            .expect("second");
        assert_eq!(
            hex::encode(&first.index_row),
            format!(
                "03d4724091a472656673c7597401000000000000000100000000{}000000000000000100000001{}",
                hash(&a),
                hash(&b)
            )
        );
        assert_eq!(
            hash(&a),
            "cfe8131b884c148cb08e73035d2094138b5f03e534c672c2fddbb887a9ed966d"
        );
        assert_eq!(
            hex::encode(&second.index_row),
            format!("03d4724091a36f707393920101c7217401{}920001", hash(&c))
        );
        assert_eq!(second.stored, vec![1]);
        assert_eq!(
            hex::encode(output_body_key(&second.index.refs[1])),
            "1a000000000000000200000001"
        );
        let rows = BTreeMap::from([
            (output_index_key(1).to_vec(), first.index_row),
            (output_index_key(2).to_vec(), second.index_row),
        ]);
        let mut fetch = |key: &[u8]| -> Result<Option<Vec<u8>>, OutputIndexError> {
            Ok(rows.get(key).cloned())
        };
        assert_eq!(
            read_output_index(&mut fetch, 2, None).expect("read"),
            Some(second.index)
        );
    }

    #[test]
    fn a_full_row_larger_than_the_container_entry_bound_reads_back() {
        let outputs: Vec<Vec<u8>> = (0..50_001_u32).map(|n| n.to_be_bytes().to_vec()).collect();
        let planned = plan_output_rows(1, &outputs, None).expect("plan");
        assert!(planned.index_row.len() > 2_000_000);
        let mut fetch = |key: &[u8]| -> Result<Option<Vec<u8>>, OutputIndexError> {
            Ok((key == output_index_key(1)).then(|| planned.index_row.clone()))
        };
        let index = read_output_index(&mut fetch, 1, None)
            .expect("read")
            .expect("index");
        assert_eq!(index, planned.index);
        assert_eq!(index.refs[50_000].position, 50_000);
    }

    #[test]
    fn a_delta_without_its_parent_is_rejected() {
        let first = plan_output_rows(1, &[body("a")], None).expect("first");
        let second =
            plan_output_rows(2, &[body("a"), body("b")], Some(&first.index)).expect("second");
        let rows = BTreeMap::from([(output_index_key(2).to_vec(), second.index_row)]);
        let mut fetch = |key: &[u8]| -> Result<Option<Vec<u8>>, OutputIndexError> {
            Ok(rows.get(key).cloned())
        };
        let error = read_output_index(&mut fetch, 2, None).expect_err("missing parent");
        assert_eq!(error.0, "PARENT_MISSING:2:1");
    }
}
