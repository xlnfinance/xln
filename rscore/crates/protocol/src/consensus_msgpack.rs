//! Exact encoder for the deterministic `msgpackr` profile used by
//! TypeScript's `encodeCanonicalConsensusBytes`.
//!
//! This is intentionally an encoder only. Typed Rust boundaries validate
//! consensus values before they reach this module; accepting arbitrary
//! MessagePack here would create a second validation path.

use std::cmp::Ordering;
use std::collections::HashMap;

use num_bigint::BigInt;
use thiserror::Error;

use crate::msgpack_wire::{MsgPackWireError, MsgPackWriter};
use crate::{CanonicalNumber, CanonicalValue, cmp_object_key};

const RECORD_BASE: u8 = 0x40;
const RECORD_LIMIT: usize = 64;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConsensusMessagePackError {
    #[error("CONSENSUS_MSGPACK_BIGINT_OUT_OF_RANGE:{0}")]
    BigIntOutOfRange(String),
    #[error("CONSENSUS_MSGPACK_DUPLICATE_OBJECT_KEY:{0}")]
    DuplicateObjectKey(String),
    #[error("CONSENSUS_MSGPACK_LENGTH_OUT_OF_RANGE:{0}")]
    LengthOutOfRange(usize),
    #[error("CONSENSUS_MSGPACK_NUMBER_INVALID:{0}")]
    NumberInvalid(String),
}

fn map_wire_error(
    error: MsgPackWireError,
    bigint_context: Option<&BigInt>,
) -> ConsensusMessagePackError {
    match error {
        MsgPackWireError::LengthOutOfRange(_, length) => {
            ConsensusMessagePackError::LengthOutOfRange(length)
        }
        MsgPackWireError::BigIntOutOfRange => ConsensusMessagePackError::BigIntOutOfRange(
            bigint_context.map_or_else(String::new, ToString::to_string),
        ),
    }
}

struct Encoder {
    writer: MsgPackWriter,
    record_shapes: HashMap<Vec<String>, usize>,
    next_record: usize,
}

impl Encoder {
    fn new() -> Self {
        Self {
            writer: MsgPackWriter::new(),
            record_shapes: HashMap::new(),
            next_record: 0,
        }
    }

    fn write_number(&mut self, value: &CanonicalNumber) -> Result<(), ConsensusMessagePackError> {
        if let Ok(unsigned) = value.as_str().parse::<u32>() {
            self.writer.write_u64(u64::from(unsigned));
            return Ok(());
        }
        if let Ok(signed) = value.as_str().parse::<i32>() {
            self.writer.write_i64(i64::from(signed));
            return Ok(());
        }
        let parsed = value
            .as_str()
            .parse::<f64>()
            .map_err(|_| ConsensusMessagePackError::NumberInvalid(value.as_str().to_string()))?;
        self.writer.write_f64(parsed);
        Ok(())
    }

    fn write_map(
        &mut self,
        entries: &[(CanonicalValue, CanonicalValue)],
    ) -> Result<(), ConsensusMessagePackError> {
        let mut ordered = entries
            .iter()
            .map(|(key, value)| {
                Ok((
                    encode_canonical_consensus_bytes(key)?,
                    encode_canonical_consensus_bytes(value)?,
                    key,
                    value,
                ))
            })
            .collect::<Result<Vec<_>, ConsensusMessagePackError>>()?;
        ordered.sort_by(|left, right| match left.0.cmp(&right.0) {
            Ordering::Equal => left.1.cmp(&right.1),
            ordering => ordering,
        });
        self.writer
            .write_map_len(ordered.len())
            .map_err(|e| map_wire_error(e, None))?;
        for (_, _, key, value) in ordered {
            self.write_value(key)?;
            self.write_value(value)?;
        }
        Ok(())
    }

    fn write_set(&mut self, entries: &[CanonicalValue]) -> Result<(), ConsensusMessagePackError> {
        let mut ordered = entries
            .iter()
            .map(|value| Ok((encode_canonical_consensus_bytes(value)?, value)))
            .collect::<Result<Vec<_>, ConsensusMessagePackError>>()?;
        ordered.sort_by(|left, right| left.0.cmp(&right.0));
        self.writer
            .write_set_header(ordered.len())
            .map_err(|e| map_wire_error(e, None))?;
        for (_, value) in ordered {
            self.write_value(value)?;
        }
        Ok(())
    }

    fn write_object(
        &mut self,
        entries: &[(String, CanonicalValue)],
    ) -> Result<(), ConsensusMessagePackError> {
        let mut ordered = entries.iter().collect::<Vec<_>>();
        ordered.sort_by(|left, right| cmp_object_key(&left.0, &right.0));
        if let Some(pair) = ordered.windows(2).find(|pair| pair[0].0 == pair[1].0) {
            return Err(ConsensusMessagePackError::DuplicateObjectKey(
                pair[0].0.clone(),
            ));
        }
        let keys = ordered
            .iter()
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        if let Some(index) = self.record_shapes.get(&keys) {
            self.writer.push(RECORD_BASE + *index as u8);
        } else {
            // msgpackr goes round its ids: a new shape takes the oldest one.
            let index = self.next_record;
            self.next_record = (index + 1) % RECORD_LIMIT;
            if self.record_shapes.len() == RECORD_LIMIT {
                self.record_shapes.retain(|_, known| *known != index);
            }
            let record_id = RECORD_BASE + index as u8;
            self.writer
                .write_record_def(record_id, &keys)
                .map_err(|e| map_wire_error(e, None))?;
            self.record_shapes.insert(keys, index);
        }
        for (_, value) in ordered {
            self.write_value(value)?;
        }
        Ok(())
    }

    fn write_value(&mut self, value: &CanonicalValue) -> Result<(), ConsensusMessagePackError> {
        match value {
            CanonicalValue::Null => self.writer.push(0xc0),
            CanonicalValue::Bool(false) => self.writer.push(0xc2),
            CanonicalValue::Bool(true) => self.writer.push(0xc3),
            CanonicalValue::Number(value) => self.write_number(value)?,
            CanonicalValue::BigInt(value) => self
                .writer
                .write_bigint(value)
                .map_err(|e| map_wire_error(e, Some(value)))?,
            CanonicalValue::String(value) => self
                .writer
                .write_string_hex_aware(value)
                .map_err(|e| map_wire_error(e, None))?,
            CanonicalValue::Array(entries) => {
                self.writer
                    .write_array_len(entries.len())
                    .map_err(|e| map_wire_error(e, None))?;
                for entry in entries {
                    self.write_value(entry)?;
                }
            }
            CanonicalValue::Map(entries) => self.write_map(entries)?,
            CanonicalValue::Set(entries) => self.write_set(entries)?,
            CanonicalValue::Object(entries) => self.write_object(entries)?,
        }
        Ok(())
    }
}

/// Produce byte-identical output to TypeScript's canonical `msgpackr` encoder
/// for the closed `CanonicalValue` domain.
pub fn encode_canonical_consensus_bytes(
    value: &CanonicalValue,
) -> Result<Vec<u8>, ConsensusMessagePackError> {
    let mut encoder = Encoder::new();
    encoder.write_value(value)?;
    Ok(encoder.writer.into_bytes())
}

#[cfg(test)]
mod tests {
    use num_bigint::BigInt;

    use super::*;

    fn number(value: i64) -> CanonicalValue {
        CanonicalValue::Number(CanonicalNumber::try_from_i64(value).expect("safe fixture number"))
    }

    fn text(value: &str) -> CanonicalValue {
        CanonicalValue::String(value.to_string())
    }

    fn hex(value: CanonicalValue) -> String {
        hex::encode(encode_canonical_consensus_bytes(&value).expect("encode fixture"))
    }

    #[test]
    fn matches_typescript_msgpackr_consensus_golden() {
        let value = CanonicalValue::Object(vec![
            ("version".into(), number(1)),
            (
                "object".into(),
                CanonicalValue::Object(vec![("z".into(), number(2)), ("a".into(), text("x"))]),
            ),
            (
                "map".into(),
                CanonicalValue::Map(vec![
                    (text("z"), CanonicalValue::BigInt(BigInt::from(2))),
                    (text("a"), CanonicalValue::BigInt(BigInt::from(1))),
                ]),
            ),
            (
                "set".into(),
                CanonicalValue::Set(vec![text("z"), text("a")]),
            ),
            (
                "bigint".into(),
                CanonicalValue::BigInt(
                    BigInt::parse_bytes(b"12345678901234567890", 10).expect("fixture bigint"),
                ),
            ),
        ]);
        assert_eq!(
            hex(value),
            "d4724095a6626967696e74a36d6170a66f626a656374a3736574a776657273696f6ecfab54a98ceb1f0ad282a161d30000000000000001a17ad30000000000000002d4724192a161a17aa17802d4730092a161a17a01"
        );
    }

    #[test]
    fn matches_typescript_integer_and_large_bigint_boundaries() {
        let values = CanonicalValue::Array(vec![
            number(63),
            number(64),
            number(4_294_967_296),
            CanonicalValue::BigInt(BigInt::from(u64::MAX)),
            CanonicalValue::BigInt(BigInt::from(u64::MAX) + BigInt::from(1_u8)),
            CanonicalValue::BigInt(-(BigInt::from(i64::MAX) + BigInt::from(2_u8))),
        ]);
        assert_eq!(
            hex(values),
            "963fcc40cb41f0000000000000cfffffffffffffffffd84200000000000000010000000000000000d842ffffffffffffffff7fffffffffffffff"
        );
    }

    /// Regression: Int512 ProofBody offsets in a dispute jBatch exceed i128.
    /// msgpackr limbs them into 64-bit words, so the ext(0x42) payload is a
    /// sign-extended big-endian two's complement padded to a multiple of eight.
    /// Capping at i128 halted the Rust replay of the production H1 recording.
    #[test]
    fn matches_typescript_msgpackr_bigints_wider_than_i128() {
        let big = |value: BigInt| hex(CanonicalValue::BigInt(value));
        let word = BigInt::from(1_u8) << 256_u32;
        assert_eq!(
            big(&word - BigInt::from(80_040_000_000_000_000_u64)),
            "c728420000000000000000fffffffffffffffffffffffffffffffffffffffffffffffffee3a40b482d8000"
        );
        assert_eq!(
            big(BigInt::from(1_u8) << 127_u32),
            "c71842000000000000000080000000000000000000000000000000"
        );
        assert_eq!(
            big(-(BigInt::from(1_u8) << 127_u32)),
            "d84280000000000000000000000000000000"
        );
        assert_eq!(
            big((BigInt::from(1_u8) << 511_u32) - BigInt::from(1_u8)),
            "c740427fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
        );
        assert_eq!(
            big(-(BigInt::from(1_u8) << 511_u32)),
            "c7404280000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
        );
    }

    #[test]
    fn reuses_record_shapes_in_the_same_order_as_msgpackr() {
        let row = |value| CanonicalValue::Object(vec![("x".into(), number(value))]);
        assert_eq!(
            hex(CanonicalValue::Array(vec![row(1), row(2)])),
            "92d4724091a178014002"
        );
    }

    #[test]
    fn gives_the_oldest_of_64_record_ids_to_the_next_new_shape_like_msgpackr() {
        let row = |id: usize| CanonicalValue::Object(vec![(format!("k{id}"), number(1))]);
        let rows = (10..75).chain([10, 11, 13, 74]).map(row).collect();
        assert!(
            hex(CanonicalValue::Array(rows))
                .ends_with("01d4724091a36b373401d4724191a36b313001d4724291a36b31310143014001")
        );
    }

    #[test]
    fn lists_ids_by_number_before_other_keys_like_typescript() {
        let rows = [("a", 3), ("10", 1), ("2", 2), ("02", 4)];
        let rows = rows.map(|(key, value)| (key.to_string(), number(value)));
        assert_eq!(
            hex(CanonicalValue::Object(rows.to_vec())),
            "d4724094a132a23130a23032a16102010403"
        );
    }

    #[test]
    fn canonical_long_hex_matches_the_typescript_bytes_extension() {
        assert_eq!(
            hex(text(&format!("0x{}", "ab".repeat(32)))),
            format!("c72048{}", "ab".repeat(32))
        );
    }
}
