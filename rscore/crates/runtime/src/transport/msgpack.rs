//! `msgpackr` value-only encoder used by the canonical Runtime socket.

use num_bigint::BigInt;
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use xln_rscore_protocol::msgpack_wire::{MsgPackWireError, MsgPackWriter};

use super::RuntimeTransportError;

mod tagged;
#[cfg(test)]
mod vectors;

const RECORD_BASE: u8 = 0x40;
const RECORD_LIMIT: usize = 64;
const STORAGE_MAGIC: u8 = 0x03;

pub(super) fn map_wire_error(error: MsgPackWireError) -> RuntimeTransportError {
    match error {
        MsgPackWireError::LengthOutOfRange(context, _) => {
            RuntimeTransportError::MessagePack(context.into())
        }
        MsgPackWireError::BigIntOutOfRange => {
            RuntimeTransportError::MessagePack("bigint-range".into())
        }
    }
}

struct Encoder {
    writer: MsgPackWriter,
    shapes: Vec<Vec<String>>,
    shape_hashes: [u64; RECORD_LIMIT],
}

impl Encoder {
    fn new() -> Self {
        Self {
            writer: MsgPackWriter::new(),
            shapes: Vec::new(),
            shape_hashes: [0; RECORD_LIMIT],
        }
    }

    fn new_framed() -> Self {
        Self {
            writer: MsgPackWriter::with_prefix_capacity(STORAGE_MAGIC, 2048),
            shapes: Vec::new(),
            shape_hashes: [0; RECORD_LIMIT],
        }
    }

    fn new_framed_with_capacity(capacity: usize) -> Self {
        Self {
            writer: MsgPackWriter::with_prefix_capacity(STORAGE_MAGIC, capacity),
            shapes: Vec::new(),
            shape_hashes: [0; RECORD_LIMIT],
        }
    }

    fn bigint(&mut self, value: &str) -> Result<(), RuntimeTransportError> {
        let parsed = value
            .parse::<BigInt>()
            .map_err(|_| RuntimeTransportError::MessagePack("bigint".into()))?;
        self.writer.write_bigint(&parsed).map_err(map_wire_error)
    }

    fn object(
        &mut self,
        object: &serde_json::Map<String, Value>,
    ) -> Result<(), RuntimeTransportError> {
        if let Some(kind) = object.get("__xlnType").and_then(Value::as_str) {
            return self.tagged(object, kind);
        }
        // ASCII map order is already UTF-16 order. Hash keys during that
        // check, but always compare the full shape before reusing a record.
        let mut h = 0xcbf29ce484222325_u64;
        for key in object.keys() {
            if !key.is_ascii() {
                let mut ordered = object.iter().collect::<Vec<_>>();
                ordered.sort_by(|left, right| left.0.encode_utf16().cmp(right.0.encode_utf16()));
                return self.object_entries(&ordered);
            }
            for &b in key.as_bytes() {
                h ^= u64::from(b);
                h = h.wrapping_mul(0x100000001b3);
            }
            h ^= 0xff;
            h = h.wrapping_mul(0x100000001b3);
        }
        self.object_map(object, h)
    }

    fn find_shape_str<'a>(
        &self,
        shape_hash: u64,
        keys: impl Iterator<Item = &'a str> + Clone,
    ) -> Option<usize> {
        for (index, &candidate_hash) in self.shape_hashes[..self.shapes.len()].iter().enumerate() {
            if candidate_hash == shape_hash
                && self.shapes[index]
                    .iter()
                    .map(String::as_str)
                    .eq(keys.clone())
            {
                return Some(index);
            }
        }
        None
    }

    fn object_map(
        &mut self,
        object: &serde_json::Map<String, Value>,
        shape_hash: u64,
    ) -> Result<(), RuntimeTransportError> {
        if let Some(index) = self.find_shape_str(shape_hash, object.keys().map(String::as_str)) {
            self.writer.push(RECORD_BASE + index as u8);
        } else {
            self.define_object_shape(object.keys().cloned().collect(), shape_hash)?;
        }
        for value in object.values() {
            self.value(value)?;
        }
        Ok(())
    }

    fn object_entries(
        &mut self,
        ordered: &[(&String, &Value)],
    ) -> Result<(), RuntimeTransportError> {
        let shape_hash = shape_hash(ordered.iter().map(|(key, _)| key.as_str()));
        if let Some(index) =
            self.find_shape_str(shape_hash, ordered.iter().map(|(key, _)| key.as_str()))
        {
            self.writer.push(RECORD_BASE + index as u8);
        } else {
            self.define_object_shape(
                ordered.iter().map(|(key, _)| (*key).clone()).collect(),
                shape_hash,
            )?;
        }
        for (_, value) in ordered {
            self.value(value)?;
        }
        Ok(())
    }

    fn object_header(&mut self, keys: &[String]) -> Result<(), RuntimeTransportError> {
        let shape_hash = shape_hash(keys.iter().map(String::as_str));
        if let Some(index) = self.find_shape_str(shape_hash, keys.iter().map(String::as_str)) {
            self.writer.push(RECORD_BASE + index as u8);
        } else {
            self.define_object_shape(keys.to_vec(), shape_hash)?;
        }
        Ok(())
    }

    fn define_object_shape(
        &mut self,
        keys: Vec<String>,
        shape_hash: u64,
    ) -> Result<(), RuntimeTransportError> {
        if self.shapes.len() >= RECORD_LIMIT {
            return Err(RuntimeTransportError::MessagePack("record-limit".into()));
        }
        let index = self.shapes.len();
        let record = RECORD_BASE + index as u8;
        self.writer
            .write_record_def(record, &keys)
            .map_err(map_wire_error)?;
        self.shape_hashes[index] = shape_hash;
        self.shapes.push(keys);
        Ok(())
    }

    fn value(&mut self, value: &Value) -> Result<(), RuntimeTransportError> {
        match value {
            Value::Null => self.writer.push(0xc0),
            Value::Bool(false) => self.writer.push(0xc2),
            Value::Bool(true) => self.writer.push(0xc3),
            Value::Number(number) => {
                if let Some(value) = number.as_u64() {
                    self.writer.write_u64(value);
                } else if let Some(value) = number.as_i64() {
                    self.writer.write_i64(value);
                } else {
                    let value = number
                        .as_f64()
                        .ok_or_else(|| RuntimeTransportError::MessagePack("number".into()))?;
                    self.writer.write_f64(value);
                }
            }
            Value::String(value) => self
                .writer
                .write_string_hex_aware(value)
                .map_err(map_wire_error)?,
            Value::Array(values) => {
                self.writer
                    .write_array_len(values.len())
                    .map_err(map_wire_error)?;
                for value in values {
                    self.value(value)?;
                }
            }
            Value::Object(object) => self.object(object)?,
        }
        Ok(())
    }
}

fn shape_hash<'a>(keys: impl Iterator<Item = &'a str>) -> u64 {
    let mut h = 0xcbf29ce484222325_u64;
    for key in keys {
        for &b in key.as_bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= 0xff;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub(super) fn required_text<'a>(
    object: &'a serde_json::Map<String, Value>,
    field: &str,
) -> Result<&'a str, RuntimeTransportError> {
    object
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| RuntimeTransportError::MessagePack(field.into()))
}

pub(crate) fn encode_transport(value: &Value) -> Result<Vec<u8>, RuntimeTransportError> {
    let mut encoder = Encoder::new();
    encoder.value(value)?;
    Ok(encoder.writer.into_bytes())
}

pub(crate) fn encode_framed(value: &Value) -> Result<Vec<u8>, RuntimeTransportError> {
    let mut encoder = Encoder::new_framed();
    encoder.value(value)?;
    Ok(encoder.writer.into_bytes())
}

/// Canonical TS RuntimeFrame storage bytes have one deliberate top-level
/// exception to ordinary key sorting: `frameHash` is appended after the
/// already-canonical frame base.  The hash itself commits the sorted base;
/// keeping it last avoids a second multi-megabyte canonicalization in TS.
/// Nested values still use the one canonical value encoder above.
pub(crate) fn encode_framed_runtime_frame(value: &Value) -> Result<Vec<u8>, RuntimeTransportError> {
    let object = value
        .as_object()
        .ok_or_else(|| RuntimeTransportError::MessagePack("runtime-frame-object".into()))?;
    let frame_hash = object
        .get_key_value("frameHash")
        .ok_or_else(|| RuntimeTransportError::MessagePack("runtime-frame-hash".into()))?;
    let mut ordered = object
        .iter()
        .filter(|(key, _)| key.as_str() != "frameHash")
        .collect::<Vec<_>>();
    ordered.sort_by(|left, right| left.0.encode_utf16().cmp(right.0.encode_utf16()));
    ordered.push(frame_hash);
    let mut encoder = Encoder::new_framed();
    encoder.object_entries(&ordered)?;
    Ok(encoder.writer.into_bytes())
}

/// Encode the Runtime-frame hash preimage and stored frame with one traversal
/// of every nested RuntimeInput value. The two top-level record shapes differ
/// only by `kind` versus the final `frameHash`; all base fields and nested
/// msgpackr record definitions are byte-identical and are reused directly.
pub(crate) fn encode_and_hash_framed_runtime_frame(
    fields: &serde_json::Map<String, Value>,
    domain: &str,
) -> Result<([u8; 32], Vec<u8>), RuntimeTransportError> {
    if fields.contains_key("kind") || fields.contains_key("frameHash") {
        return Err(RuntimeTransportError::MessagePack(
            "runtime-frame-base-fields".into(),
        ));
    }
    let mut ordered = fields.iter().collect::<Vec<_>>();
    ordered.sort_by(|left, right| left.0.encode_utf16().cmp(right.0.encode_utf16()));

    let mut stored_keys = ordered
        .iter()
        .map(|(key, _)| (*key).clone())
        .collect::<Vec<_>>();
    stored_keys.push("frameHash".into());
    let entity_input_count = fields
        .get("runtimeInput")
        .and_then(|input| input.get("entityInputs"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let estimated_bytes = 4_096 + entity_input_count.saturating_mul(3_072);
    let mut stored = Encoder::new_framed_with_capacity(estimated_bytes);
    stored.object_header(&stored_keys)?;
    let mut value_ranges = Vec::with_capacity(ordered.len());
    for (_, value) in &ordered {
        let start = stored.writer.len();
        stored.value(value)?;
        value_ranges.push(start..stored.writer.len());
    }

    let mut hash_keys = ordered
        .iter()
        .map(|(key, _)| (*key).clone())
        .collect::<Vec<_>>();
    hash_keys.push("kind".into());
    let inserted_empty_entity_hashes = !fields.contains_key("canonicalEntityHashes");
    if inserted_empty_entity_hashes {
        hash_keys.push("canonicalEntityHashes".into());
    }
    hash_keys.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    let mut hash_header = Encoder::new();
    hash_header.object_header(&hash_keys)?;
    let mut kind_value = MsgPackWriter::new();
    kind_value
        .write_string_hex_aware(domain)
        .map_err(map_wire_error)?;
    // The stored encoder already owns every potentially multi-megabyte field.
    // Hash those exact byte ranges directly instead of copying the complete
    // Runtime input into a second preimage buffer. The logical byte stream is
    // unchanged; only the transient duplicate allocation is removed.
    let stored_bytes = stored.writer.as_bytes();
    let mut frame_digest = Sha256::new();
    frame_digest.update([STORAGE_MAGIC]);
    frame_digest.update(hash_header.writer.as_bytes());
    let mut base_index = 0;
    for key in &hash_keys {
        if key == "kind" {
            frame_digest.update(kind_value.as_bytes());
        } else if inserted_empty_entity_hashes && key == "canonicalEntityHashes" {
            frame_digest.update([0x90]);
        } else if let Some(range) = value_ranges.get(base_index) {
            frame_digest.update(&stored_bytes[range.clone()]);
            base_index += 1;
        } else {
            return Err(RuntimeTransportError::MessagePack(
                "runtime-frame-hash-fields".into(),
            ));
        }
    }
    if base_index != ordered.len() {
        return Err(RuntimeTransportError::MessagePack(
            "runtime-frame-hash-cardinality".into(),
        ));
    }
    let frame_hash: [u8; 32] = frame_digest.finalize().into();

    let mut frame_hash_text = String::with_capacity(66);
    frame_hash_text.push_str("0x");
    for byte in frame_hash {
        use std::fmt::Write as _;
        write!(&mut frame_hash_text, "{byte:02x}")
            .expect("writing a digest into String cannot fail");
    }
    stored
        .writer
        .write_string_hex_aware(&frame_hash_text)
        .map_err(map_wire_error)?;
    Ok((frame_hash, stored.writer.into_bytes()))
}

pub(crate) fn decode_framed(bytes: &[u8]) -> Result<Value, RuntimeTransportError> {
    crate::decode_storage_payload(bytes)
        .map_err(|error| RuntimeTransportError::MessagePack(error.to_string()))
}

pub(crate) fn decode_transport(bytes: &[u8]) -> Result<Value, RuntimeTransportError> {
    crate::storage_msgpack::decode_transport_payload(bytes)
        .map_err(|error| RuntimeTransportError::MessagePack(error.to_string()))
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value, json};
    use sha2::{Digest as _, Sha256};

    use super::*;

    fn assert_one_pass_matches_two_pass(mut fields: Map<String, Value>) {
        let domain = "xln-runtime-frame-v1";
        let mut hash_fields = fields.clone();
        hash_fields.insert("kind".into(), Value::String(domain.into()));
        hash_fields
            .entry("canonicalEntityHashes")
            .or_insert_with(|| Value::Array(vec![]));
        let expected_hash: [u8; 32] =
            Sha256::digest(encode_framed(&Value::Object(hash_fields)).expect("old hash preimage"))
                .into();
        fields.insert(
            "frameHash".into(),
            Value::String(format!("0x{}", hex::encode(expected_hash))),
        );
        let expected_bytes =
            encode_framed_runtime_frame(&Value::Object(fields)).expect("old frame bytes");
        let mut base = match decode_framed(&expected_bytes).expect("decode old frame") {
            Value::Object(base) => base,
            _ => panic!("frame object"),
        };
        base.remove("frameHash");
        let (actual_hash, actual_bytes) =
            encode_and_hash_framed_runtime_frame(&base, domain).expect("one pass");
        assert_eq!(actual_hash, expected_hash);
        assert_eq!(actual_bytes, expected_bytes);
    }

    #[test]
    fn one_pass_runtime_frame_encoding_preserves_exact_canonical_bytes() {
        let Value::Object(fields) = json!({
            "height": 7,
            "runtimeInput": {
                "runtimeTxs": [],
                "entityInputs": [
                    {"entityId": format!("0x{}", "11".repeat(32)), "txs": [{"type": "accountInput"}]},
                    {"entityId": format!("0x{}", "22".repeat(32)), "txs": [{"type": "accountInput"}]}
                ]
            },
            "touchedEntities": []
        }) else {
            unreachable!()
        };
        assert_one_pass_matches_two_pass(fields.clone());
        let mut with_entity_hashes = fields;
        with_entity_hashes.insert(
            "canonicalEntityHashes".into(),
            json!([{"entityId": format!("0x{}", "33".repeat(32)), "hash": format!("0x{}", "44".repeat(32))}]),
        );
        assert_one_pass_matches_two_pass(with_entity_hashes);
    }
}
