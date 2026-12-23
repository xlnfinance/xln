use xln_rscore_protocol::CanonicalValue;

use super::primitives::{bigint, get, integer, shape, stack, string};

pub(super) fn leg(value: Option<&CanonicalValue>, code: &str) -> Result<(), String> {
    let fields = shape(
        value,
        &[
            "jurisdiction",
            "entityId",
            "counterpartyEntityId",
            "tokenId",
            "amount",
        ],
        &[],
        code,
    )?;
    stack(get(fields, "jurisdiction"), &format!("{code}_JURISDICTION"))?;
    for (key, suffix) in [
        ("entityId", "ENTITY"),
        ("counterpartyEntityId", "COUNTERPARTY"),
    ] {
        string(get(fields, key), &format!("{code}_{suffix}"))?;
    }
    integer(get(fields, "tokenId"), &format!("{code}_TOKEN"), 1)?;
    bigint(get(fields, "amount"), &format!("{code}_AMOUNT"), Some(1))
}

pub(super) fn pull(value: Option<&CanonicalValue>, code: &str) -> Result<(), String> {
    let fields = shape(
        value,
        &[
            "pullId",
            "tokenId",
            "amount",
            "signedAmount",
            "deadline",
            "fullHash",
            "partialRoot",
        ],
        &[],
        code,
    )?;
    for key in ["pullId", "fullHash", "partialRoot"] {
        string(get(fields, key), &format!("{code}_{key}"))?;
    }
    integer(get(fields, "tokenId"), &format!("{code}_TOKEN"), 1)?;
    integer(get(fields, "deadline"), &format!("{code}_DEADLINE"), 1)?;
    bigint(get(fields, "amount"), &format!("{code}_AMOUNT"), Some(0))?;
    bigint(
        get(fields, "signedAmount"),
        &format!("{code}_SIGNED_AMOUNT"),
        None,
    )
}

pub(super) fn reveal_witness(value: Option<&CanonicalValue>, code: &str) -> Result<(), String> {
    let fields = shape(value, &["fillRatio", "fullSecret", "reveals"], &[], code)?;
    integer(get(fields, "fillRatio"), &format!("{code}_RATIO"), 0)?;
    string(get(fields, "fullSecret"), &format!("{code}_SECRET"))?;
    let Some(CanonicalValue::Array(reveals)) = get(fields, "reveals") else {
        return Err(format!("{code}_REVEALS"));
    };
    if reveals.len() != 4 {
        return Err(format!("{code}_REVEALS_LENGTH"));
    }
    for (index, value) in reveals.iter().enumerate() {
        string(Some(value), &format!("{code}_REVEAL_{index}"))?;
    }
    Ok(())
}
