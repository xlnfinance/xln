//! Decoder for the canonical `msgpackr` storage profile used by xln LevelDB.
//!
//! This is not a JSON parser. `serde_json::Value` is used only as the existing
//! validated boundary value tree while the Runtime replay is brought online;
//! production bytes enter here directly from LevelDB (`0x03 || msgpackr`).

use std::rc::Rc;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use num_bigint::BigInt;
use serde_json::{Map, Number, Value};
use thiserror::Error;

const STORAGE_MAGIC: u8 = 0x03;
const RECORD_BASE: u8 = 0x40;
const MAX_DEPTH: usize = 256;
const MAX_CONTAINER_ENTRIES: usize = 2_000_000;
/// A record instance takes one marker byte, yet copies the key strings of its definition.
/// The key bytes of all instances share a budget of this many per input byte. Each key of an
/// instance comes with a value of at least one byte, so records whose keys average at most
/// 64 bytes always fit. The longest field name in the xln formats is 48 bytes.
const KEY_BYTES_PER_INPUT_BYTE: usize = 64;
/// Uint768 is the widest integer domain (`core/protocol/boundary/integer-ranges.ts`): twelve
/// 64-bit magnitude limbs and one sign limb. The decimal conversion is quadratic in this length.
const MAX_BIGINT_BYTES: usize = 13 * 8;
const JS_MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const HEX_BYTES_MIN_LENGTH: usize = 16;
/// A peer message decodes to at most this many units, counted on its bytes. Every encoded
/// value is one unit, record definitions and a Set's array included. A Map, Set, record
/// instance, BigInt or byte array is a tree object of about 640 bytes and costs
/// `OBJECT_UNITS` more. Every Map entry costs `ENTRY_UNITS` more, and every record entry
/// `ENTRY_UNITS` plus one per `UNIT_BYTES` of its copied key. A unit stands for one 32-byte
/// tree slot, so a message holds about 1 GiB of tree beyond its own bytes, whatever its
/// size. TypeScript counts the same units on the same bytes before msgpackr builds anything
/// (`core/protocol/serialization/transport-units.ts`). Durable rows are the Runtime's own
/// and decode without this bound.
const MAX_TRANSPORT_DECODED_UNITS: u64 = 32 * 1024 * 1024;
const OBJECT_UNITS: u64 = 20;
const ENTRY_UNITS: u64 = 2;
const UNIT_BYTES: u64 = 32;
/// msgpackr compiles a reader for a record it reads often, from source that escapes its
/// keys. A definition pays for that code: `DEFINITION_UNITS`, and eight more units for
/// each unit of its copied keys.
const DEFINITION_UNITS: u64 = 1024;
const ESCAPED_KEY_UNITS: u64 = 8;
const HEX: &[u8; 16] = b"0123456789abcdef";

fn hex_text(bytes: &[u8]) -> Option<String> {
    if bytes.len() < HEX_BYTES_MIN_LENGTH {
        return None;
    }
    let mut output = String::with_capacity(2 + bytes.len() * 2);
    output.push_str("0x");
    for byte in bytes {
        output.push(char::from(HEX[usize::from(byte >> 4)]));
        output.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    Some(output)
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum StorageMessagePackError {
    #[error("RUNTIME_STORAGE_MSGPACK_MAGIC:{0}")]
    Magic(u8),
    #[error("RUNTIME_STORAGE_MSGPACK_TRUNCATED:offset={offset}:needed={needed}")]
    Truncated { offset: usize, needed: usize },
    #[error("RUNTIME_STORAGE_MSGPACK_MARKER:offset={offset}:marker={marker:#04x}")]
    Marker { offset: usize, marker: u8 },
    #[error("RUNTIME_STORAGE_MSGPACK_UTF8:offset={0}")]
    Utf8(usize),
    #[error("RUNTIME_STORAGE_MSGPACK_NUMBER:{0}")]
    Number(String),
    #[error("RUNTIME_STORAGE_MSGPACK_CONTAINER:{0}")]
    Container(usize),
    #[error("RUNTIME_STORAGE_MSGPACK_DEPTH")]
    Depth,
    #[error("RUNTIME_STORAGE_MSGPACK_RECORD_ID:{0:#04x}")]
    RecordId(u8),
    #[error("RUNTIME_STORAGE_MSGPACK_RECORD_KEYS")]
    RecordKeys,
    #[error("RUNTIME_STORAGE_MSGPACK_EXTENSION:type={extension_type}:length={length}")]
    Extension { extension_type: i8, length: usize },
    #[error("RUNTIME_STORAGE_MSGPACK_TRAILING:{0}")]
    Trailing(usize),
    #[error("RUNTIME_TRANSPORT_DECODED_UNITS_EXCEEDED:{0}")]
    DecodedUnits(u64),
}

struct Decoder<'a> {
    bytes: &'a [u8],
    offset: usize,
    records: Vec<Option<Rc<[String]>>>,
    record_key_budget: usize,
    units: u64,
    max_units: u64,
}

impl<'a> Decoder<'a> {
    fn new(bytes: &'a [u8], max_units: u64) -> Self {
        Self {
            bytes,
            offset: 0,
            records: Vec::new(),
            record_key_budget: bytes.len().saturating_mul(KEY_BYTES_PER_INPUT_BYTE),
            units: 0,
            max_units,
        }
    }

    /// Pay for tree memory before it is allocated.
    fn charge(&mut self, units: u64) -> Result<(), StorageMessagePackError> {
        self.units = self.units.saturating_add(units);
        if self.units > self.max_units {
            return Err(StorageMessagePackError::DecodedUnits(self.units));
        }
        Ok(())
    }

    fn charge_object(&mut self, entries: usize) -> Result<(), StorageMessagePackError> {
        let entries = u64::try_from(entries).unwrap_or(u64::MAX);
        self.charge(OBJECT_UNITS.saturating_add(entries.saturating_mul(ENTRY_UNITS)))
    }

    /// Every entry costs at least one unit later, so a claim that cannot fit is refused
    /// before its slots are reserved.
    fn require_units_room(&self, entries: usize) -> Result<(), StorageMessagePackError> {
        let needed = self
            .units
            .saturating_add(u64::try_from(entries).unwrap_or(u64::MAX));
        if needed > self.max_units {
            return Err(StorageMessagePackError::DecodedUnits(needed));
        }
        Ok(())
    }

    /// Refuse a container whose claimed arity cannot fit in the unread input.
    /// Every array element (and every map key and value) costs at least one
    /// marker byte, so a larger claim is guaranteed to end in `Truncated`
    /// anyway — checking it here keeps the `with_capacity` reservation
    /// proportional to the payload instead of the adversarially claimed
    /// arity (a 41-byte input claiming 2M-entry arrays per level otherwise
    /// reserves hundreds of MiB before the first failure).
    fn require_fits_input(&self, claimed_bytes: usize) -> Result<(), StorageMessagePackError> {
        if self.bytes.len() - self.offset < claimed_bytes {
            return Err(StorageMessagePackError::Truncated {
                offset: self.offset,
                needed: claimed_bytes,
            });
        }
        Ok(())
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], StorageMessagePackError> {
        let end = self
            .offset
            .checked_add(length)
            .ok_or(StorageMessagePackError::Truncated {
                offset: self.offset,
                needed: length,
            })?;
        let value = self
            .bytes
            .get(self.offset..end)
            .ok_or(StorageMessagePackError::Truncated {
                offset: self.offset,
                needed: length,
            })?;
        self.offset = end;
        Ok(value)
    }

    fn byte(&mut self) -> Result<u8, StorageMessagePackError> {
        Ok(self.take(1)?[0])
    }

    fn fixed<const N: usize>(&mut self) -> Result<[u8; N], StorageMessagePackError> {
        let offset = self.offset;
        self.take(N)?
            .try_into()
            .map_err(|_| StorageMessagePackError::Truncated { offset, needed: N })
    }

    fn length(&mut self, bytes: usize) -> Result<usize, StorageMessagePackError> {
        let raw = self.take(bytes)?;
        let value = match bytes {
            1 => u64::from(raw[0]),
            2 => u64::from(u16::from_be_bytes([raw[0], raw[1]])),
            4 => u64::from(u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]])),
            _ => return Err(StorageMessagePackError::Container(bytes)),
        };
        usize::try_from(value).map_err(|_| StorageMessagePackError::Container(usize::MAX))
    }

    /// String and binary payloads are bounded by the input, record keys by
    /// their budget. An array or map entry costs far more memory than its one
    /// input byte, so its count has its own bound.
    fn require_entries(length: usize) -> Result<(), StorageMessagePackError> {
        if length > MAX_CONTAINER_ENTRIES {
            return Err(StorageMessagePackError::Container(length));
        }
        Ok(())
    }

    fn string(&mut self, length: usize) -> Result<Value, StorageMessagePackError> {
        let offset = self.offset;
        let value = std::str::from_utf8(self.take(length)?)
            .map_err(|_| StorageMessagePackError::Utf8(offset))?;
        Ok(Value::String(value.to_owned()))
    }

    fn array(&mut self, length: usize, depth: usize) -> Result<Value, StorageMessagePackError> {
        Self::require_entries(length)?;
        self.require_fits_input(length)?;
        self.require_units_room(length)?;
        let mut output = Vec::with_capacity(length);
        for _ in 0..length {
            output.push(self.value(depth + 1)?);
        }
        Ok(Value::Array(output))
    }

    fn map(&mut self, length: usize, depth: usize) -> Result<Value, StorageMessagePackError> {
        Self::require_entries(length)?;
        // Each entry holds a key and a value: two markers minimum.
        self.require_fits_input(length.saturating_mul(2))?;
        self.require_units_room(length.saturating_mul(2))?;
        self.charge_object(length)?;
        let mut rows = Vec::with_capacity(length);
        for _ in 0..length {
            rows.push(Value::Array(vec![
                self.value(depth + 1)?,
                self.value(depth + 1)?,
            ]));
        }
        Ok(tagged("Map", Value::Array(rows)))
    }

    fn record(&mut self, id: u8, depth: usize) -> Result<Value, StorageMessagePackError> {
        let index = usize::from(id.saturating_sub(RECORD_BASE));
        let keys = self
            .records
            .get(index)
            .and_then(Option::as_ref)
            .map(Rc::clone)
            .ok_or(StorageMessagePackError::RecordId(id))?;
        self.charge_object(keys.len())?;
        self.charge(copied_key_units(&keys))?;
        let mut output = Map::new();
        // A key is copied only when its value is read, and is paid for first.
        // A nested instance therefore never holds copies its input did not buy.
        for key in keys.iter() {
            self.record_key_budget = self
                .record_key_budget
                .checked_sub(key.len())
                .ok_or(StorageMessagePackError::Container(key.len()))?;
            output.insert(key.clone(), self.value(depth + 1)?);
        }
        Ok(Value::Object(output))
    }

    fn record_definition(
        &mut self,
        payload: &[u8],
        depth: usize,
    ) -> Result<Value, StorageMessagePackError> {
        let [id] = payload else {
            return Err(StorageMessagePackError::RecordKeys);
        };
        if !(RECORD_BASE..0x80).contains(id) {
            return Err(StorageMessagePackError::RecordId(*id));
        }
        let Value::Array(values) = self.value(depth + 1)? else {
            return Err(StorageMessagePackError::RecordKeys);
        };
        let keys = values
            .into_iter()
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or(StorageMessagePackError::RecordKeys)
            })
            .collect::<Result<Vec<_>, _>>()?;
        self.charge(
            DEFINITION_UNITS
                .saturating_add(copied_key_units(&keys).saturating_mul(ESCAPED_KEY_UNITS)),
        )?;
        let index = usize::from(*id - RECORD_BASE);
        if self.records.len() <= index {
            self.records.resize(index + 1, None);
        }
        self.records[index] = Some(keys.into());
        self.record(*id, depth)
    }

    /// msgpackr reads a record definition only in the one-byte fixext form.
    fn extension(
        &mut self,
        length: usize,
        depth: usize,
        fixed: bool,
    ) -> Result<Value, StorageMessagePackError> {
        let extension_type = self.byte()? as i8;
        let payload = self.take(length)?.to_vec();
        match extension_type {
            0x72 if fixed => self.record_definition(&payload, depth),
            0x48 => {
                hex_text(&payload)
                    .map(Value::String)
                    .ok_or(StorageMessagePackError::Extension {
                        extension_type,
                        length,
                    })
            }
            0x73 if payload == [0] => {
                self.charge_object(0)?;
                match self.value(depth + 1)? {
                    Value::Array(values) => Ok(tagged("Set", Value::Array(values))),
                    _ => Err(StorageMessagePackError::RecordKeys),
                }
            }
            // msgpackr writes the overflow BigInt as 64-bit limbs, most
            // significant first: one big-endian two's-complement payload whose
            // length is a multiple of eight. Int512 ProofBody offsets in a
            // durable dispute jBatch are 40 bytes wide, not 16.
            0x42 if (8..=MAX_BIGINT_BYTES).contains(&length) && length.is_multiple_of(8) => {
                self.bigint(BigInt::from_signed_bytes_be(&payload))
            }
            0x74 if !payload.is_empty() => {
                self.charge_object(0)?;
                typed_array(payload[0], &payload[1..])
            }
            _ => Err(StorageMessagePackError::Extension {
                extension_type,
                length,
            }),
        }
    }

    fn float(&mut self, bits: u64) -> Result<Value, StorageMessagePackError> {
        let value = f64::from_bits(bits);
        // No canonical value holds a negative zero: read as 0, it would hash as another number.
        if value == 0.0 && value.is_sign_negative() {
            return Err(StorageMessagePackError::Number("-0".into()));
        }
        if value.is_finite() && value.fract() == 0.0 && value.abs() <= JS_MAX_SAFE_INTEGER {
            if value >= 0.0 {
                return Ok(Value::Number(Number::from(value as u64)));
            }
            return Ok(Value::Number(Number::from(value as i64)));
        }
        Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| StorageMessagePackError::Number(value.to_string()))
    }

    fn value(&mut self, depth: usize) -> Result<Value, StorageMessagePackError> {
        if depth > MAX_DEPTH {
            return Err(StorageMessagePackError::Depth);
        }
        self.charge(1)?;
        let marker_offset = self.offset;
        let marker = self.byte()?;
        match marker {
            0x00..=0x3f => Ok(Value::Number(Number::from(marker))),
            0x40..=0x7f
                if self
                    .records
                    .get(usize::from(marker - RECORD_BASE))
                    .is_some_and(Option::is_some) =>
            {
                self.record(marker, depth)
            }
            0x40..=0x7f => Ok(Value::Number(Number::from(marker))),
            0x80..=0x8f => self.map(usize::from(marker & 0x0f), depth),
            0x90..=0x9f => self.array(usize::from(marker & 0x0f), depth),
            0xa0..=0xbf => self.string(usize::from(marker & 0x1f)),
            0xc0 => Ok(Value::Null),
            0xc2 => Ok(Value::Bool(false)),
            0xc3 => Ok(Value::Bool(true)),
            0xc4 => {
                let length = self.length(1)?;
                self.binary(length)
            }
            0xc5 => {
                let length = self.length(2)?;
                self.binary(length)
            }
            0xc6 => {
                let length = self.length(4)?;
                self.binary(length)
            }
            0xc7 => {
                let length = self.length(1)?;
                self.extension(length, depth, false)
            }
            0xc8 => {
                let length = self.length(2)?;
                self.extension(length, depth, false)
            }
            0xc9 => {
                let length = self.length(4)?;
                self.extension(length, depth, false)
            }
            0xca => {
                let raw: [u8; 4] =
                    self.take(4)?
                        .try_into()
                        .map_err(|_| StorageMessagePackError::Truncated {
                            offset: self.offset,
                            needed: 4,
                        })?;
                self.float(f64::from(f32::from_bits(u32::from_be_bytes(raw))).to_bits())
            }
            0xcb => {
                let raw = self.fixed()?;
                self.float(u64::from_be_bytes(raw))
            }
            0xcc => Ok(Value::Number(Number::from(self.byte()?))),
            0xcd => Ok(Value::Number(Number::from(u16::from_be_bytes(
                self.take(2)?
                    .try_into()
                    .map_err(|_| StorageMessagePackError::Truncated {
                        offset: self.offset,
                        needed: 2,
                    })?,
            )))),
            0xce => Ok(Value::Number(Number::from(u32::from_be_bytes(
                self.take(4)?
                    .try_into()
                    .map_err(|_| StorageMessagePackError::Truncated {
                        offset: self.offset,
                        needed: 4,
                    })?,
            )))),
            0xcf => {
                let raw = self.fixed()?;
                self.bigint(BigInt::from(u64::from_be_bytes(raw)))
            }
            0xd0 => Ok(Value::Number(Number::from(i8::from_be_bytes([
                self.byte()?
            ])))),
            0xd1 => Ok(Value::Number(Number::from(i16::from_be_bytes(
                self.take(2)?
                    .try_into()
                    .map_err(|_| StorageMessagePackError::Truncated {
                        offset: self.offset,
                        needed: 2,
                    })?,
            )))),
            0xd2 => Ok(Value::Number(Number::from(i32::from_be_bytes(
                self.take(4)?
                    .try_into()
                    .map_err(|_| StorageMessagePackError::Truncated {
                        offset: self.offset,
                        needed: 4,
                    })?,
            )))),
            0xd3 => {
                let raw = self.fixed()?;
                self.bigint(BigInt::from(i64::from_be_bytes(raw)))
            }
            0xd4 => self.extension(1, depth, true),
            0xd5 => self.extension(2, depth, true),
            0xd6 => self.extension(4, depth, true),
            0xd7 => self.extension(8, depth, true),
            0xd8 => self.extension(16, depth, true),
            0xd9 => {
                let length = self.length(1)?;
                self.string(length)
            }
            0xda => {
                let length = self.length(2)?;
                self.string(length)
            }
            0xdb => {
                let length = self.length(4)?;
                self.string(length)
            }
            0xdc => {
                let length = self.length(2)?;
                self.array(length, depth)
            }
            0xdd => {
                let length = self.length(4)?;
                self.array(length, depth)
            }
            0xde => {
                let length = self.length(2)?;
                self.map(length, depth)
            }
            0xdf => {
                let length = self.length(4)?;
                self.map(length, depth)
            }
            0xe0..=0xff => Ok(Value::Number(Number::from(i8::from_be_bytes([marker])))),
            _ => Err(StorageMessagePackError::Marker {
                offset: marker_offset,
                marker,
            }),
        }
    }

    fn bigint(&mut self, value: BigInt) -> Result<Value, StorageMessagePackError> {
        self.charge_object(0)?;
        Ok(tagged("BigInt", Value::String(value.to_string())))
    }

    fn binary(&mut self, length: usize) -> Result<Value, StorageMessagePackError> {
        let bytes = self.take(length)?;
        self.charge_object(0)?;
        typed_array(1, bytes)
    }
}

fn copied_key_units(keys: &[String]) -> u64 {
    keys.iter().fold(0, |units, key| {
        units.saturating_add(u64::try_from(key.len()).unwrap_or(u64::MAX) / UNIT_BYTES)
    })
}

fn tagged(kind: &str, value: Value) -> Value {
    Value::Object(Map::from_iter([
        ("__xlnType".to_string(), Value::String(kind.to_string())),
        ("value".to_string(), value),
    ]))
}

fn typed_array(kind: u8, bytes: &[u8]) -> Result<Value, StorageMessagePackError> {
    let name = match kind {
        1 => "Uint8Array",
        _ => {
            return Err(StorageMessagePackError::Extension {
                extension_type: 0x74,
                length: bytes.len().saturating_add(1),
            });
        }
    };
    Ok(Value::Object(Map::from_iter([
        (
            "__xlnType".to_string(),
            Value::String("TypedArray".to_string()),
        ),
        ("kind".to_string(), Value::String(name.to_string())),
        ("value".to_string(), Value::String(BASE64.encode(bytes))),
    ])))
}

/// Decode exactly one magic-framed xln storage value.
pub fn decode_storage_payload(bytes: &[u8]) -> Result<Value, StorageMessagePackError> {
    let Some((&magic, body)) = bytes.split_first() else {
        return Err(StorageMessagePackError::Magic(0));
    };
    if magic != STORAGE_MAGIC {
        return Err(StorageMessagePackError::Magic(magic));
    }
    decode_body(body, u64::MAX)
}

/// Decode exactly one magic-framed value that a peer or client sent.
pub fn decode_peer_payload(bytes: &[u8]) -> Result<Value, StorageMessagePackError> {
    match bytes.split_first() {
        Some((&STORAGE_MAGIC, body)) => decode_transport_payload(body),
        Some((&magic, _)) => Err(StorageMessagePackError::Magic(magic)),
        None => Err(StorageMessagePackError::Magic(0)),
    }
}

/// Decode exactly one unframed canonical transport value. WebSocket payload
/// encryption wraps the MessagePack body directly; LevelDB alone prepends the
/// storage magic byte.
pub(crate) fn decode_transport_payload(body: &[u8]) -> Result<Value, StorageMessagePackError> {
    decode_body(body, MAX_TRANSPORT_DECODED_UNITS)
}

fn decode_body(body: &[u8], max_units: u64) -> Result<Value, StorageMessagePackError> {
    let mut decoder = Decoder::new(body, max_units);
    let value = decoder.value(0)?;
    if decoder.offset != body.len() {
        return Err(StorageMessagePackError::Trailing(
            body.len() - decoder.offset,
        ));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).expect("fixture hex"))
            .collect()
    }

    #[test]
    fn decodes_msgpackr_records_maps_sets_and_bigints() {
        let body = bytes(
            "d4724095a6626967696e74a36d6170a66f626a656374a3736574a776657273696f6ecfab54a98ceb1f0ad282a161d30000000000000001a17ad30000000000000002d4724192a161a17aa17802d4730092a161a17a01",
        );
        let mut payload = vec![STORAGE_MAGIC];
        payload.extend(body);
        let value = decode_storage_payload(&payload).expect("decode golden");
        assert_eq!(value["version"], Value::Number(Number::from(1)));
        assert_eq!(value["object"]["a"], Value::String("x".into()));
        assert_eq!(value["bigint"]["value"], "12345678901234567890");
        assert_eq!(value["map"]["__xlnType"], "Map");
        assert_eq!(value["set"]["__xlnType"], "Set");
    }

    /// The TypeScript scanner counts the same units on the same bytes (`transport-units.test.ts`).
    #[test]
    fn counts_the_units_typescript_counts() {
        let body = bytes(
            "d4724095a6626967696e74a36d6170a66f626a656374a3736574a776657273696f6ecfab54a98ceb1f0ad282a161d30000000000000001a17ad30000000000000002d4724192a161a17aa17802d4730092a161a17a01",
        );
        let mut decoder = Decoder::new(&body, u64::MAX);
        decoder.value(0).expect("decode golden");
        assert_eq!(decoder.units, 2_230);
        // A 1024-byte key defined once, then two more instances: each copy pays 32 units.
        let mut long_keys = vec![0x93, 0xd4, 0x72, 0x40, 0x91, 0xda, 0x04, 0x00];
        long_keys.resize(long_keys.len() + 1024, b'k');
        long_keys.extend_from_slice(&[0x00, 0x40, 0x00, 0x40, 0x00]);
        let mut decoder = Decoder::new(&long_keys, u64::MAX);
        decoder.value(0).expect("decode long keys");
        assert_eq!(decoder.units, 1_451);
        // A key written as canonical hex bytes is the same string in both engines.
        let mut hex_key = vec![0xd4, 0x72, 0x40, 0x91, 0xd8, 0x48];
        hex_key.resize(hex_key.len() + 16, 0xab);
        hex_key.push(0x01);
        let mut decoder = Decoder::new(&hex_key, u64::MAX);
        decoder.value(0).expect("decode hex key");
        assert_eq!(decoder.units, 1_059);
    }

    /// msgpackr refuses a record definition in the ext8, ext16 or ext32 form.
    #[test]
    fn reads_a_record_definition_only_in_the_fixext_form() {
        assert_eq!(
            decode_body(&bytes("c701724091a16101"), u64::MAX),
            Err(StorageMessagePackError::Extension {
                extension_type: 0x72,
                length: 1,
            }),
        );
    }

    /// One byte per empty Map used to buy a 640-byte tree object without limit: 24 MB of
    /// them held about 17 GB. Each now pays 21 units before it is allocated, and a peer
    /// message stops at its bound while durable rows do not.
    #[test]
    fn a_peer_message_of_empty_maps_stops_at_its_unit_bound() {
        let maps = |count: u16| {
            let mut body = vec![0xdc];
            body.extend_from_slice(&count.to_be_bytes());
            body.resize(body.len() + usize::from(count), 0x80);
            body
        };
        assert!(decode_body(&maps(1_000), 21_001).is_ok());
        assert_eq!(
            decode_body(&maps(1_000), 21_000),
            Err(StorageMessagePackError::DecodedUnits(21_001)),
        );
        let mut row = vec![STORAGE_MAGIC];
        row.extend(maps(60_000));
        assert!(decode_storage_payload(&row).is_ok());
        // The array and 47 maps fit in 988 units; the 48th pays 21 at once.
        assert_eq!(
            decode_body(&maps(48), 1_000),
            Err(StorageMessagePackError::DecodedUnits(1_009)),
        );
        // Sixty thousand slots cannot fit in a thousand units: none are reserved.
        assert_eq!(
            decode_body(&maps(60_000), 1_000),
            Err(StorageMessagePackError::DecodedUnits(60_001)),
        );
    }

    /// Values that no canonical encoder writes: negative zero in both widths, and `undefined`.
    #[test]
    fn refuses_values_the_canonical_encoder_never_writes() {
        for body in ["cb8000000000000000", "ca80000000", "d40000"] {
            let mut payload = vec![STORAGE_MAGIC];
            payload.extend(bytes(body));
            assert!(decode_storage_payload(&payload).is_err(), "{body}");
        }
    }

    #[test]
    fn reuses_record_shapes() {
        let mut payload = vec![STORAGE_MAGIC];
        payload.extend(bytes("92d4724091a178014002"));
        let value = decode_storage_payload(&payload).expect("decode records");
        assert_eq!(value[0]["x"], 1);
        assert_eq!(value[1]["x"], 2);
    }

    /// A megabyte key defined once, then two million instances of two bytes each.
    #[test]
    fn refuses_record_instances_that_outgrow_the_key_budget() {
        let mut payload = vec![STORAGE_MAGIC, 0x92, 0xd4, 0x72, 0x40, 0x91, 0xdb];
        payload.extend_from_slice(&1_000_000_u32.to_be_bytes());
        payload.resize(payload.len() + 1_000_000, b'a');
        payload.extend_from_slice(&[0xc0, 0xdd]);
        payload.extend_from_slice(&2_000_000_u32.to_be_bytes());
        for _ in 0..2_000_000 {
            payload.extend_from_slice(&[0x40, 0xc0]);
        }
        assert_eq!(
            decode_storage_payload(&payload),
            Err(StorageMessagePackError::Container(1_000_000)),
        );
    }

    /// Two million empty keys, then instances nested as each other's first value: no instance
    /// may copy the key list before its values arrive.
    #[test]
    fn nested_record_instances_do_not_copy_their_key_list() {
        let mut payload = vec![STORAGE_MAGIC, 0xd4, 0x72, 0x40, 0xdd];
        payload.extend_from_slice(&2_000_000_u32.to_be_bytes());
        payload.resize(payload.len() + 2_000_000, 0xa0);
        payload.resize(payload.len() + 256, 0x40);
        assert_eq!(
            decode_storage_payload(&payload),
            Err(StorageMessagePackError::Depth),
        );
    }

    /// Two 31-byte field names over one-byte values: about a third of the key budget.
    #[test]
    fn decodes_thousands_of_instances_of_one_record() {
        const KEYS: [&str; 2] = [
            "cumulativeExecutionSourceAmount",
            "cumulativeExecutionTargetAmount",
        ];
        const ROWS: u16 = 5_000;
        let mut payload = vec![STORAGE_MAGIC, 0xdc];
        payload.extend_from_slice(&ROWS.to_be_bytes());
        payload.extend_from_slice(&[0xd4, 0x72, 0x40, 0x92]);
        for key in KEYS {
            payload.push(0xa0 | u8::try_from(key.len()).expect("fixstr length"));
            payload.extend_from_slice(key.as_bytes());
        }
        payload.extend_from_slice(&[0x01, 0x02]);
        for _ in 1..ROWS {
            payload.extend_from_slice(&[0x40, 0x01, 0x02]);
        }
        let value = decode_storage_payload(&payload).expect("honest records");
        let rows = value.as_array().expect("rows");
        assert_eq!(rows.len(), usize::from(ROWS));
        assert_eq!(rows[0][KEYS[0]], 1);
        assert_eq!(rows[usize::from(ROWS) - 1][KEYS[1]], 2);
    }

    /// The uint256 and Uint768 maxima decode; one limb past Uint768 does not.
    #[test]
    fn bounds_the_bigint_extension_to_the_widest_protocol_integer() {
        let decode = |limbs: u8| {
            let mut payload = vec![STORAGE_MAGIC, 0xc7, limbs * 8, 0x42];
            payload.resize(payload.len() + 8, 0x00);
            payload.resize(payload.len() + usize::from(limbs - 1) * 8, 0xff);
            decode_storage_payload(&payload)
        };
        for (limbs, bits) in [(5_u8, 256_u32), (13, 768)] {
            let maximum = (BigInt::from(1_u8) << bits) - BigInt::from(1_u8);
            let value = decode(limbs).expect("protocol integer");
            assert_eq!(value["value"], maximum.to_string());
        }
        assert_eq!(
            decode(14),
            Err(StorageMessagePackError::Extension {
                extension_type: 0x42,
                length: 112,
            }),
        );
    }

    #[test]
    fn decodes_canonical_hex_bytes_extension_back_to_string() {
        let mut payload = vec![STORAGE_MAGIC];
        payload.extend(bytes(&format!("c72048{}", "ab".repeat(32))));
        assert_eq!(
            decode_storage_payload(&payload).expect("decode canonical hex"),
            Value::String(format!("0x{}", "ab".repeat(32))),
        );
    }

    #[test]
    fn normalizes_exact_js_float_integers_without_rounding_fractional_values() {
        let mut exact = vec![STORAGE_MAGIC, 0xcb];
        exact.extend_from_slice(&1_784_000_000_000_f64.to_bits().to_be_bytes());
        assert_eq!(
            decode_storage_payload(&exact).expect("exact JS integer"),
            Value::Number(Number::from(1_784_000_000_000_u64)),
        );
        let fractional_bits = 1.5_f64.to_bits().to_be_bytes();
        let mut fractional = vec![STORAGE_MAGIC, 0xcb];
        fractional.extend_from_slice(&fractional_bits);
        assert_eq!(
            decode_storage_payload(&fractional).expect("fractional number"),
            Value::Number(Number::from_f64(1.5).expect("finite")),
        );
    }
}
