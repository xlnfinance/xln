use super::MsgPackWriter;

#[test]
fn lower_hex_uses_the_exact_fixext16_and_ext8_ext16_ext32_boundaries() {
    for (length, header) in [
        (16, "d848"),
        (17, "c71148"),
        (255, "c7ff48"),
        (256, "c8010048"),
        (65_535, "c8ffff48"),
        (65_536, "c90001000048"),
    ] {
        let mut writer = MsgPackWriter::with_prefix(0x03);
        let text = format!("0x{}", "a9".repeat(length));
        writer.write_string_hex_aware(&text).expect("write hex");
        let bytes = writer.as_bytes();
        let expected = hex::decode(format!("03{header}")).expect("header");
        assert_eq!(&bytes[..expected.len()], expected);
        assert_eq!(bytes.len(), expected.len() + length);
        assert!(bytes[expected.len()..].iter().all(|byte| *byte == 0xa9));
    }
}

#[test]
fn noncanonical_hex_preserves_plain_text_and_surrounding_wire_bytes() {
    for (text, header) in [
        (format!("0x{}", "ab".repeat(15)), "d920"),
        (format!("0X{}", "ab".repeat(16)), "d922"),
        (format!("0x{}a", "ab".repeat(16)), "d923"),
        (format!("0xAb{}", "ab".repeat(15)), "d922"),
        (format!("0x{}é{}", "ab".repeat(8), "ab".repeat(7)), "d922"),
        (format!("0x{}aF", "ab".repeat(15)), "d922"),
        (format!("0x{}fg", "ab".repeat(126)), "da0100"),
        (format!("0x{}fg", "ab".repeat(32_766)), "db00010000"),
    ] {
        let mut writer = MsgPackWriter::with_prefix(0x03);
        writer.write_array_len(3).expect("array");
        writer.write_u64(7);
        writer.write_string_hex_aware(&text).expect("write text");
        writer.write_u64(9);
        let mut expected = hex::decode(format!("039307{header}")).expect("header");
        expected.extend_from_slice(text.as_bytes());
        expected.push(9);
        assert_eq!(writer.as_bytes(), expected);
    }
}

#[test]
fn hex_record_key_is_text_even_when_its_value_is_an_extension() {
    let key = format!("0x{}", "ab".repeat(16));
    let mut writer = MsgPackWriter::new();
    writer
        .write_record_def(0x40, std::slice::from_ref(&key))
        .expect("record");
    writer.write_string_hex_aware(&key).expect("value");
    let mut expected = vec![0xd4, 0x72, 0x40, 0x91, 0xd9, 0x22];
    expected.extend_from_slice(key.as_bytes());
    expected.extend_from_slice(&[0xd8, 0x48]);
    expected.extend_from_slice(&[0xab; 16]);
    assert_eq!(writer.as_bytes(), expected);
}
