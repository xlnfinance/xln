//! Reads the shape of stored JSON. One set of readers serves every restore module, and each
//! module's error adds its own prefix to the reason.

use num_bigint::BigInt;
use serde_json::{Map, Value};
use thiserror::Error;
use xln_rscore_protocol::JS_MAX_SAFE_INTEGER;

/// Stored JSON does not have the shape that its reader requires.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
#[error("{0}")]
pub struct InvalidJson(pub(crate) String);

fn invalid(kind: &str, path: &str) -> InvalidJson {
    InvalidJson(format!("{kind}:{path}"))
}

pub(crate) fn object<'a>(
    value: &'a Value,
    path: &str,
) -> Result<&'a Map<String, Value>, InvalidJson> {
    value.as_object().ok_or_else(|| invalid("OBJECT", path))
}

/// The object has the expected fields and no others.
pub(crate) fn exact_fields(
    value: &Map<String, Value>,
    expected: &[&str],
    path: &str,
) -> Result<(), InvalidJson> {
    let mut actual = value.keys().map(String::as_str).collect::<Vec<_>>();
    actual.sort_unstable();
    let mut expected = expected.to_vec();
    expected.sort_unstable();
    if actual == expected {
        return Ok(());
    }
    Err(InvalidJson(format!("FIELDS:{path}:{}", actual.join(","))))
}

pub(crate) fn required<'a>(
    value: &'a Map<String, Value>,
    name: &str,
    path: &str,
) -> Result<&'a Value, InvalidJson> {
    value
        .get(name)
        .ok_or_else(|| InvalidJson(format!("FIELD:{path}.{name}")))
}

pub(crate) fn text(value: &Value, path: &str) -> Result<String, InvalidJson> {
    value
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid("TEXT", path))
}

/// An integer that TypeScript can hold exactly.
pub(crate) fn unsigned(value: &Value, path: &str) -> Result<u64, InvalidJson> {
    value
        .as_u64()
        .filter(|value| *value <= JS_MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid("UNSIGNED", path))
}

pub(crate) fn unsigned_usize(value: &Value, path: &str) -> Result<usize, InvalidJson> {
    usize::try_from(unsigned(value, path)?).map_err(|_| invalid("UNSIGNED", path))
}

/// `{"__xlnType":"BigInt","value":"…"}`.
pub(crate) fn bigint(value: &Value, path: &str) -> Result<BigInt, InvalidJson> {
    let value = object(value, path)?;
    if value.len() != 2 || value.get("__xlnType").and_then(Value::as_str) != Some("BigInt") {
        return Err(invalid("BIGINT", path));
    }
    value
        .get("value")
        .and_then(Value::as_str)
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| invalid("BIGINT", path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_reason_names_the_rule_and_the_path() {
        let row = json!({"a": 1, "b": 9_007_199_254_740_992_u64});
        let fields = object(&row, "row").expect("object");
        let reasons = [
            object(&json!([]), "row").err(),
            exact_fields(fields, &["a"], "row").err(),
            required(fields, "c", "row").err(),
            text(&row["a"], "row.a").err(),
            unsigned(&row["b"], "row.b").err(),
            unsigned_usize(&json!(-1), "row.c").err(),
            bigint(&json!(1), "row.d").err(),
            bigint(&json!({"__xlnType": "BigInt", "value": "1n"}), "row.e").err(),
            bigint(&json!({"__xlnType": "Map", "value": "1"}), "row.f").err(),
        ]
        .map(|error| error.expect("refused").to_string());
        assert_eq!(
            reasons,
            [
                "OBJECT:row",
                "FIELDS:row:a,b",
                "FIELD:row.c",
                "TEXT:row.a",
                "UNSIGNED:row.b",
                "UNSIGNED:row.c",
                "OBJECT:row.d",
                "BIGINT:row.e",
                "BIGINT:row.f",
            ]
        );
        assert_eq!(exact_fields(fields, &["b", "a"], "row"), Ok(()));
        let one = bigint(&json!({"__xlnType": "BigInt", "value": "-7"}), "row");
        assert_eq!(one, Ok((-7).into()));
    }
}
