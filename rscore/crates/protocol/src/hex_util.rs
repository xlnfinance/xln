//! Shared canonical lowercase and ASCII hex parsing helpers.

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

pub fn decode_canonical_hex_array<const N: usize>(value: &str) -> Option<[u8; N]> {
    let payload = value.strip_prefix("0x")?;
    if payload.len() != N * 2 {
        return None;
    }
    let mut output = [0_u8; N];
    for (index, pair) in payload.as_bytes().chunks_exact(2).enumerate() {
        let high = hex_nibble(pair[0])?;
        let low = hex_nibble(pair[1])?;
        output[index] = (high << 4) | low;
    }
    Some(output)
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
        assert_eq!(hex_nibble_ascii(b'F'), Some(15));
    }
}
