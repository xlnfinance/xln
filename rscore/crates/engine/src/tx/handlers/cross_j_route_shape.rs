//! Exact peer-route boundary, mirroring core/extensions/cross-j/route-shape.ts.
//! Validate before canonicalization: unhashed metadata is still protocol input.

use crate::cross_j_route::OpeningRefusal;
use xln_rscore_protocol::CanonicalValue;

mod objects;
mod primitives;

use objects::{leg, pull, reveal_witness};
use primitives::{bigint, get, identity, integer, literal, shape};
const REQUIRED: &[&str] = &[
    "orderId",
    "source",
    "target",
    "status",
    "createdAt",
    "updatedAt",
];
const OPTIONAL: &[&str] = &[
    "routeHash",
    "sourceSignerId",
    "sourceHubSignerId",
    "targetHubSignerId",
    "targetSignerId",
    "sourcePull",
    "targetPull",
    "fillSeq",
    "cumulativeFillRatio",
    "executionSourceAmount",
    "executionTargetAmount",
    "sourceRegistryFillRatio",
    "targetRegistryFillRatio",
    "sourceReveal",
    "openingRefusal",
];
const IDENTITIES: &[&str] = &[
    "orderId",
    "routeHash",
    "sourceSignerId",
    "sourceHubSignerId",
    "targetHubSignerId",
    "targetSignerId",
];
/// An intent states opening terms only. The route hash does not cover these fields,
/// so a sender could otherwise claim progress that nobody made.
pub(crate) const PROGRESS: &[&str] = &[
    "fillSeq",
    "cumulativeFillRatio",
    "executionSourceAmount",
    "executionTargetAmount",
    "sourceRegistryFillRatio",
    "targetRegistryFillRatio",
    "sourceReveal",
    "openingRefusal",
];

/// What both Accounts sign and the book admits: an order that nobody has traded or closed yet.
/// TS `isCrossJurisdictionOpeningRoute`.
pub fn is_opening(route: &[(String, CanonicalValue)]) -> bool {
    matches!(get(route, "status"), Some(CanonicalValue::String(status)) if status == "resting")
        && PROGRESS.iter().all(|key| get(route, key).is_none())
}

const INTEGERS: &[&str] = &[
    "updatedAt",
    "fillSeq",
    "cumulativeFillRatio",
    "sourceRegistryFillRatio",
    "targetRegistryFillRatio",
];
const BIGINTS: &[&str] = &["executionSourceAmount", "executionTargetAmount"];

fn number_text(value: &CanonicalValue) -> Option<&str> {
    match value {
        CanonicalValue::Number(number) => Some(number.as_str()),
        _ => None,
    }
}

/// Returns only the TS rejection text; the caller wraps ACCOUNT_TX_VALIDATION.
/// Sender-owned route metadata must never survive admission just because its
/// canonical hash and paired pull were valid (e.g. a missing updatedAt).
pub fn validate(value: &CanonicalValue) -> Result<(), String> {
    let code = "CROSS_J_SWAP_OFFER_ROUTE";
    let fields = shape(Some(value), REQUIRED, OPTIONAL, code)?;
    for key in IDENTITIES {
        if let Some(value) = get(fields, key) {
            identity(Some(value), &format!("{code}_{key}"))?;
        }
    }
    for key in INTEGERS {
        if let Some(value) = get(fields, key) {
            integer(Some(value), &format!("{code}_{key}"), 0)?;
        }
    }
    for key in [
        "cumulativeFillRatio",
        "sourceRegistryFillRatio",
        "targetRegistryFillRatio",
    ] {
        if let Some(ratio) = get(fields, key).and_then(number_text)
            && ratio.parse::<u16>().is_err()
        {
            return Err(format!("{code}_{key}"));
        }
    }
    for key in BIGINTS {
        if let Some(value) = get(fields, key) {
            bigint(Some(value), &format!("{code}_{key}"), None)?;
        }
    }
    integer(get(fields, "createdAt"), &format!("{code}_createdAt"), 1)?;
    leg(get(fields, "source"), &format!("{code}_SOURCE"))?;
    leg(get(fields, "target"), &format!("{code}_TARGET"))?;
    type Validator = fn(Option<&CanonicalValue>, &str) -> Result<(), String>;
    let nested: &[(&str, &str, Validator)] = &[
        ("sourcePull", "SOURCE_PULL", pull),
        ("targetPull", "TARGET_PULL", pull),
        ("sourceReveal", "SOURCE_REVEAL", reveal_witness),
    ];
    for (key, suffix, validate) in nested {
        if let Some(value) = get(fields, key) {
            validate(Some(value), &format!("{code}_{suffix}"))?;
        }
    }
    literal(
        get(fields, "status"),
        &[
            "intent",
            "target_prepared",
            "resting",
            "partially_filled",
            "clear_requested",
            "clearing",
            "settled",
            "cancelled",
        ],
        &format!("{code}_STATUS"),
    )?;
    if let Some(reason) = get(fields, "openingRefusal") {
        let reasons = OpeningRefusal::ALL.map(OpeningRefusal::as_str);
        literal(Some(reason), &reasons, &format!("{code}_openingRefusal"))?;
        if crate::cross_j_route::text(value, "status") != Some("cancelled") {
            return Err(format!("{code}_openingRefusal_STATUS"));
        }
    }
    if matches!(get(fields, "status"), Some(CanonicalValue::String(status)) if status == "intent")
        && let Some(key) = PROGRESS.iter().find(|key| get(fields, key).is_some())
    {
        return Err(format!("{code}_INTENT_{key}"));
    }
    Ok(())
}
