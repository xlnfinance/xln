//! Shared canonical lowercase and ASCII hex parsing and encoding helpers.

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

#[inline]
fn write_hex_lower(out: &mut String, bytes: &[u8]) {
    for &byte in bytes {
        out.push(char::from(HEX_LOWER[usize::from(byte >> 4)]));
        out.push(char::from(HEX_LOWER[usize::from(byte & 0x0f)]));
    }
}

pub fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len().saturating_mul(2));
    write_hex_lower(&mut output, bytes);
    output
}

pub fn encode_hex_prefixed(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len().saturating_mul(2).saturating_add(2));
    output.push_str("0x");
    write_hex_lower(&mut output, bytes);
    output
}

#[inline]
pub fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

#[inline]
pub fn hex_nibble_ascii(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub fn is_canonical_hex(value: &str, bytes: usize) -> bool {
    value.strip_prefix("0x").is_some_and(|payload| {
        payload.len() == bytes * 2 && payload.bytes().all(|b| hex_nibble(b).is_some())
    })
}

fn decode_hex_bytes_with(value: &str, nibble: fn(u8) -> Option<u8>) -> Option<Vec<u8>> {
    let payload = value.strip_prefix("0x")?;
    if !payload.len().is_multiple_of(2) {
        return None;
    }
    let mut output = Vec::with_capacity(payload.len() / 2);
    for pair in payload.as_bytes().chunks_exact(2) {
        output.push((nibble(pair[0])? << 4) | nibble(pair[1])?);
    }
    Some(output)
}

fn decode_hex_array_with<const N: usize>(
    value: &str,
    nibble: fn(u8) -> Option<u8>,
) -> Option<[u8; N]> {
    let payload = value.strip_prefix("0x")?;
    if payload.len() != N * 2 {
        return None;
    }
    let mut output = [0_u8; N];
    for (index, pair) in payload.as_bytes().chunks_exact(2).enumerate() {
        output[index] = (nibble(pair[0])? << 4) | nibble(pair[1])?;
    }
    Some(output)
}

pub fn decode_canonical_hex_array<const N: usize>(value: &str) -> Option<[u8; N]> {
    decode_hex_array_with(value, hex_nibble)
}

pub fn decode_hex_array_ascii<const N: usize>(value: &str) -> Option<[u8; N]> {
    decode_hex_array_with(value, hex_nibble_ascii)
}

pub fn decode_canonical_hex_bytes(value: &str) -> Option<Vec<u8>> {
    decode_hex_bytes_with(value, hex_nibble)
}

pub fn decode_hex_bytes_ascii(value: &str) -> Option<Vec<u8>> {
    decode_hex_bytes_with(value, hex_nibble_ascii)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_lowercase_hex_rejects_uppercase_and_unprefixed() {
        assert!(is_canonical_hex(&format!("0x{}", "ab".repeat(32)), 32));
        assert!(!is_canonical_hex(&format!("0x{}", "AB".repeat(32)), 32));
        assert!(!is_canonical_hex(&"ab".repeat(32), 32));
        assert_eq!(
            decode_canonical_hex_array::<2>("0x01ef"),
            Some([0x01, 0xef])
        );
        assert_eq!(decode_canonical_hex_array::<2>("0x01EF"), None);
        assert_eq!(decode_canonical_hex_array::<2>("01ef"), None);
        assert_eq!(decode_hex_array_ascii::<2>("0x01EF"), Some([0x01, 0xef]));
        assert_eq!(decode_hex_array_ascii::<2>("01EF"), None);
        assert_eq!(decode_canonical_hex_bytes("0x"), Some(vec![]));
        assert_eq!(decode_canonical_hex_bytes("0x0aFF"), None);
        assert_eq!(decode_hex_bytes_ascii("0x0aFF"), Some(vec![0x0a, 0xff]));
        assert_eq!(decode_hex_bytes_ascii("0x0af"), None);
        assert_eq!(hex_nibble_ascii(b'F'), Some(15));
        assert_eq!(encode_hex_lower(&[]), "");
        assert_eq!(encode_hex_prefixed(&[]), "0x");
        assert_eq!(encode_hex_lower(&[0x00, 0x0a, 0xff]), "000aff");
        assert_eq!(encode_hex_prefixed(&[0x00, 0x0a, 0xff]), "0x000aff");
    }
}
