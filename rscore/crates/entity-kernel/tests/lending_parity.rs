use xln_rscore_protocol::CanonicalValue;
fn object(entries: Vec<(&str, CanonicalValue)>) -> CanonicalValue {
    CanonicalValue::Object(entries.into_iter().map(|(k, v)| (k.into(), v)).collect())
}

#[test]
fn retired_pool_state_cannot_be_restored() {
    let old = object(vec![
        ("pools", CanonicalValue::Map(vec![])),
        ("loans", CanonicalValue::Map(vec![])),
    ]);
    let result = xln_rscore_entity_kernel::decode_canonical_lending_state(&old);
    assert!(
        result.is_err(),
        "retired pool schema must never reenter execution"
    );
}
