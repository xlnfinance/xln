use super::{Encoder, FRAMED_CAPACITY, encode_framed, shape_hash};
use serde_json::json;

#[test]
fn ascii_shapes_use_canonical_keys_and_frame_local_record_ids() {
    let rows = json!([{"2": 2, "10": 1}, {"10": 3, "2": 4}, {}, {}]);
    for _ in 0..2 {
        let bytes = encode_framed(&rows).expect("encode rows");
        assert_eq!(
            hex::encode(bytes),
            "0394d4724092a132a231300201400403d472419041"
        );
    }
}

#[test]
fn unicode_after_ascii_uses_utf16_order_and_reuses_the_sorted_shape() {
    // U+10000 precedes U+E000 under JS UTF-16 ordering but follows it in UTF-8.
    let rows = json!([
        {"A": 1, "\u{e000}": 3, "\u{10000}": 2},
        {"A": 4, "\u{10000}": 5, "\u{e000}": 6}
    ]);
    let bytes = encode_framed(&rows).expect("encode rows");
    assert_eq!(
        hex::encode(bytes),
        "0392d4724093a141a4f0908080a3ee808001020340040506"
    );
}

#[test]
fn hash_collision_does_not_reuse_a_different_record() {
    let mut encoder = Encoder::new_framed(FRAMED_CAPACITY);
    encoder.writer.write_array_len(3).expect("array");
    // Deliberately put the first shape in the second one's hash bucket.
    let hash = shape_hash(["b"].into_iter());
    encoder
        .define_object_shape(vec!["a".into()], hash)
        .expect("first shape");
    encoder.writer.write_u64(1);
    encoder.value(&json!({"b": 2})).expect("new shape");
    encoder.value(&json!({"b": 3})).expect("same shape");
    assert_eq!(encoder.shape_hashes[..2], [hash, hash]);
    assert_eq!(encoder.find_shape_str(hash, ["a"].into_iter()), Some(0));
    assert_eq!(encoder.find_shape_str(hash, ["b"].into_iter()), Some(1));
    assert_eq!(
        hex::encode(encoder.writer.as_bytes()),
        "0393d4724091a16101d4724191a162024103"
    );
}

/// Same bytes as msgpackr in `consensus-msgpack-rust-parity.test.ts`.
#[test]
fn the_oldest_of_64_record_ids_goes_to_the_next_new_shape() {
    let row = |id: usize| json!({(format!("k{id}")): 1});
    let rows = (10..75).chain([10, 11, 13, 74]).map(row).collect();
    let bytes = encode_framed(&rows).expect("encode rows");
    assert!(
        hex::encode(&bytes)
            .ends_with("01d4724091a36b373401d4724191a36b313001d4724291a36b31310143014001")
    );
    assert_eq!(super::decode_framed(&bytes).expect("decode rows"), rows);
}
