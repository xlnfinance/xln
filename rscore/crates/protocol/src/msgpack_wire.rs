//! Low-level deterministic `msgpackr` wire primitives shared between the
//! consensus encoder (`consensus_msgpack`) and the runtime transport encoder.

use num_bigint::{BigInt, Sign};

use crate::hex_util::hex_nibble;

const HEX_BYTES_EXTENSION: u8 = 0x48;
const HEX_BYTES_MIN_LENGTH: usize = 16;

fn hex_candidate(value: &str) -> Option<&[u8]> {
    let payload = value.as_bytes().strip_prefix(b"0x")?;
    if payload.len() < HEX_BYTES_MIN_LENGTH * 2 || payload.len() % 2 != 0 {
        return None;
    }
    // Above str32's limit, keep malformed text on the string-length error
    // path before reserving any space for the speculative extension.
    if u32::try_from(value.len()).is_err() && payload.iter().any(|byte| hex_nibble(*byte).is_none())
    {
        return None;
    }
    Some(payload)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MsgPackWireError {
    LengthOutOfRange(&'static str, usize),
    BigIntOutOfRange,
}

#[derive(Default)]
pub struct MsgPackWriter {
    bytes: Vec<u8>,
}

impl MsgPackWriter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_prefix(prefix: u8) -> Self {
        Self {
            bytes: vec![prefix],
        }
    }

    pub fn with_prefix_capacity(prefix: u8, capacity: usize) -> Self {
        let mut bytes = Vec::with_capacity(capacity.max(1));
        bytes.push(prefix);
        Self { bytes }
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    pub fn push(&mut self, byte: u8) {
        self.bytes.push(byte);
    }

    pub fn extend_from_slice(&mut self, slice: &[u8]) {
        self.bytes.extend_from_slice(slice);
    }

    pub fn write_len(
        &mut self,
        context: &'static str,
        length: usize,
        fix: u8,
        fix_limit: usize,
        marker16: u8,
        marker32: u8,
    ) -> Result<(), MsgPackWireError> {
        if length <= fix_limit {
            let length = u8::try_from(length)
                .map_err(|_| MsgPackWireError::LengthOutOfRange(context, length))?;
            self.bytes.push(fix | length);
        } else if let Ok(length) = u16::try_from(length) {
            self.bytes.push(marker16);
            self.bytes.extend_from_slice(&length.to_be_bytes());
        } else {
            let length = u32::try_from(length)
                .map_err(|_| MsgPackWireError::LengthOutOfRange(context, length))?;
            self.bytes.push(marker32);
            self.bytes.extend_from_slice(&length.to_be_bytes());
        }
        Ok(())
    }

    pub fn write_array_len(&mut self, length: usize) -> Result<(), MsgPackWireError> {
        self.write_len("length", length, 0x90, 15, 0xdc, 0xdd)
    }

    pub fn write_map_len(&mut self, length: usize) -> Result<(), MsgPackWireError> {
        self.write_len("length", length, 0x80, 15, 0xde, 0xdf)
    }

    pub fn write_plain_string(&mut self, value: &str) -> Result<(), MsgPackWireError> {
        let bytes = value.as_bytes();
        match bytes.len() {
            length @ 0..=31 => self.bytes.push(0xa0 | length as u8),
            length @ 32..=255 => self.bytes.extend_from_slice(&[0xd9, length as u8]),
            length @ 256..=65_535 => {
                self.bytes.push(0xda);
                self.bytes.extend_from_slice(&(length as u16).to_be_bytes());
            }
            length => {
                let length = u32::try_from(length)
                    .map_err(|_| MsgPackWireError::LengthOutOfRange("string-length", length))?;
                self.bytes.push(0xdb);
                self.bytes.extend_from_slice(&length.to_be_bytes());
            }
        }
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }

    pub fn write_string_hex_aware(&mut self, value: &str) -> Result<(), MsgPackWireError> {
        const HEX_LUT: [u8; 256] = {
            let mut lut = [0xff_u8; 256];
            let mut b = b'0';
            while b <= b'9' {
                lut[b as usize] = b - b'0';
                b += 1;
            }
            let mut b = b'a';
            while b <= b'f' {
                lut[b as usize] = b - b'a' + 10;
                b += 1;
            }
            lut
        };
        let Some(payload) = hex_candidate(value) else {
            return self.write_plain_string(value);
        };
        let start = self.bytes.len();
        let length = payload.len() / 2;
        self.write_extension_header(HEX_BYTES_EXTENSION, length)?;
        let out_start = self.bytes.len();
        self.bytes.resize(out_start + length, 0);
        for (dst, pair) in self.bytes[out_start..]
            .iter_mut()
            .zip(payload.chunks_exact(2))
        {
            let high = HEX_LUT[usize::from(pair[0])];
            let low = HEX_LUT[usize::from(pair[1])];
            if (high | low) >= 16 {
                // A noncanonical nibble makes the *entire* value ordinary text.
                self.bytes.truncate(start);
                return self.write_plain_string(value);
            }
            *dst = (high << 4) | low;
        }
        Ok(())
    }

    pub fn write_extension_header(
        &mut self,
        kind: u8,
        payload_length: usize,
    ) -> Result<(), MsgPackWireError> {
        match payload_length {
            1 => self.bytes.push(0xd4),
            2 => self.bytes.push(0xd5),
            4 => self.bytes.push(0xd6),
            8 => self.bytes.push(0xd7),
            16 => self.bytes.push(0xd8),
            length @ 0..=255 => self.bytes.extend_from_slice(&[0xc7, length as u8]),
            length @ 256..=65_535 => {
                self.bytes.push(0xc8);
                self.bytes.extend_from_slice(&(length as u16).to_be_bytes());
            }
            length => {
                let length = u32::try_from(length)
                    .map_err(|_| MsgPackWireError::LengthOutOfRange("extension-length", length))?;
                self.bytes.push(0xc9);
                self.bytes.extend_from_slice(&length.to_be_bytes());
            }
        }
        self.bytes.push(kind);
        Ok(())
    }

    pub fn write_extension(&mut self, kind: u8, payload: &[u8]) -> Result<(), MsgPackWireError> {
        self.write_extension_header(kind, payload.len())?;
        self.bytes.extend_from_slice(payload);
        Ok(())
    }

    pub fn write_set_header(&mut self, length: usize) -> Result<(), MsgPackWireError> {
        self.bytes.extend_from_slice(&[0xd4, 0x73, 0x00]);
        self.write_array_len(length)
    }

    pub fn write_record_def(
        &mut self,
        record_id: u8,
        keys: &[String],
    ) -> Result<(), MsgPackWireError> {
        self.bytes.extend_from_slice(&[0xd4, 0x72, record_id]);
        self.write_array_len(keys.len())?;
        for key in keys {
            // msgpackr record keys are JavaScript property names, never hex extensions.
            self.write_plain_string(key)?;
        }
        Ok(())
    }

    pub fn write_u64(&mut self, value: u64) {
        match value {
            0..=63 => self.bytes.push(value as u8),
            64..=255 => self.bytes.extend_from_slice(&[0xcc, value as u8]),
            256..=65_535 => {
                self.bytes.push(0xcd);
                self.bytes.extend_from_slice(&(value as u16).to_be_bytes());
            }
            65_536..=4_294_967_295 => {
                self.bytes.push(0xce);
                self.bytes.extend_from_slice(&(value as u32).to_be_bytes());
            }
            _ => self.write_f64(value as f64),
        }
    }

    pub fn write_i64(&mut self, value: i64) {
        if value >= 0 {
            self.write_u64(value as u64);
        } else if value >= -32 {
            self.bytes.push(value as i8 as u8);
        } else if value >= i8::MIN as i64 {
            self.bytes.extend_from_slice(&[0xd0, value as i8 as u8]);
        } else if value >= i16::MIN as i64 {
            self.bytes.push(0xd1);
            self.bytes.extend_from_slice(&(value as i16).to_be_bytes());
        } else if value >= i32::MIN as i64 {
            self.bytes.push(0xd2);
            self.bytes.extend_from_slice(&(value as i32).to_be_bytes());
        } else {
            self.write_f64(value as f64);
        }
    }

    pub fn write_f64(&mut self, value: f64) {
        self.bytes.push(0xcb);
        self.bytes.extend_from_slice(&value.to_bits().to_be_bytes());
    }

    pub fn write_bigint(&mut self, value: &BigInt) -> Result<(), MsgPackWireError> {
        if let Ok(value) = i64::try_from(value) {
            self.bytes.push(0xd3);
            self.bytes.extend_from_slice(&value.to_be_bytes());
            return Ok(());
        }
        if value.sign() != Sign::Minus
            && let Ok(value) = u64::try_from(value)
        {
            self.bytes.push(0xcf);
            self.bytes.extend_from_slice(&value.to_be_bytes());
            return Ok(());
        }
        // msgpackr limbs the overflow BigInt into 64-bit words, most
        // significant first: big-endian two's complement padded with the sign
        // byte to a multiple of eight. Beyond 65_536 bits msgpackr switches
        // to an unpadded format; nothing in consensus or runtime is that wide.
        let payload = value.to_signed_bytes_be();
        if payload.len() > 8_192 {
            return Err(MsgPackWireError::BigIntOutOfRange);
        }
        let padding = (8 - payload.len() % 8) % 8;
        self.write_extension_header(0x42, payload.len() + padding)?;
        if padding > 0 {
            let fill = if value.sign() == Sign::Minus { 0xff } else { 0 };
            self.bytes.resize(self.bytes.len() + padding, fill);
        }
        self.bytes.extend_from_slice(&payload);
        Ok(())
    }
}

#[cfg(test)]
#[path = "wire/msgpack_tests.rs"]
mod tests;
