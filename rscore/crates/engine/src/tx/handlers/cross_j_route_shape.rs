//! Exact peer-route boundary, mirroring core/extensions/cross-j/route-shape.ts.
//! Validate before canonicalization: unhashed metadata is still protocol input.

use xln_rscore_protocol::CanonicalValue;

mod objects;
mod primitives;

use objects::{close_proof, dispute, domain, leg, pending_reveal, pull, registry, time_policy};
use primitives::{bigint, get, identity, integer, literal, shape};
const REQUIRED: &[&str] = &[
    "orderId",
    "makerEntityId",
    "hubEntityId",
    "source",
    "target",
    "sourceDisputeConfig",
    "targetDisputeConfig",
    "status",
    "createdAt",
    "updatedAt",
];
const OPTIONAL: &[&str] = &[
    "routeHash",
    "bookOwnerEntityId",
    "venueId",
    "sourceSignerId",
    "sourceHubSignerId",
    "targetHubSignerId",
    "targetSignerId",
    "bookHubSignerId",
    "sourcePull",
    "targetPull",
    "sourceCloseProof",
    "targetCloseProof",
    "priceTicks",
    "fillSeq",
    "cumulativeFillRatio",
    "executionSourceAmount",
    "executionTargetAmount",
    "domain",
    "timePolicy",
    "sourceRegistryRecord",
    "targetRegistryRecord",
    "pendingSourceRegistryReveal",
    "pendingTargetRegistryReveal",
    "expiresAt",
];
const IDENTITIES: &[&str] = &[
    "orderId",
    "makerEntityId",
    "hubEntityId",
    "routeHash",
    "bookOwnerEntityId",
    "venueId",
    "sourceSignerId",
    "sourceHubSignerId",
    "targetHubSignerId",
    "targetSignerId",
    "bookHubSignerId",
];
/// An intent states opening terms only. The route hash does not cover these
/// fields, and a stored claim of progress stopped the hub at its expiry sweep.
pub(crate) const PROGRESS: &[&str] = &[
    "fillSeq",
    "cumulativeFillRatio",
    "executionSourceAmount",
    "executionTargetAmount",
    "sourceCloseProof",
    "targetCloseProof",
    "sourceRegistryRecord",
    "targetRegistryRecord",
    "pendingSourceRegistryReveal",
    "pendingTargetRegistryReveal",
];

/// What both Accounts sign and the book admits: an order that nobody has traded or closed yet.
/// TS `isCrossJurisdictionOpeningRoute`.
pub fn is_opening(route: &[(String, CanonicalValue)]) -> bool {
    matches!(get(route, "status"), Some(CanonicalValue::String(status)) if status == "resting")
        && PROGRESS.iter().all(|key| get(route, key).is_none())
}

const INTEGERS: &[&str] = &[
    "createdAt",
    "updatedAt",
    "fillSeq",
    "cumulativeFillRatio",
    "expiresAt",
];
const BIGINTS: &[&str] = &[
    "priceTicks",
    "executionSourceAmount",
    "executionTargetAmount",
];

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
    if let Some(ratio) = get(fields, "cumulativeFillRatio").and_then(number_text)
        && ratio.parse::<u16>().is_err()
    {
        return Err(format!("{code}_cumulativeFillRatio"));
    }
    for key in BIGINTS {
        if let Some(value) = get(fields, key) {
            bigint(Some(value), &format!("{code}_{key}"), None)?;
        }
    }
    leg(get(fields, "source"), &format!("{code}_SOURCE"))?;
    leg(get(fields, "target"), &format!("{code}_TARGET"))?;
    dispute(
        get(fields, "sourceDisputeConfig"),
        &format!("{code}_SOURCE_DISPUTE"),
    )?;
    dispute(
        get(fields, "targetDisputeConfig"),
        &format!("{code}_TARGET_DISPUTE"),
    )?;
    type Validator = fn(Option<&CanonicalValue>, &str) -> Result<(), String>;
    let nested: &[(&str, &str, Validator)] = &[
        ("sourcePull", "SOURCE_PULL", pull),
        ("targetPull", "TARGET_PULL", pull),
        ("sourceCloseProof", "SOURCE_CLOSE", close_proof),
        ("targetCloseProof", "TARGET_CLOSE", close_proof),
        ("domain", "DOMAIN", domain),
        ("timePolicy", "TIME", time_policy),
        ("sourceRegistryRecord", "SOURCE_REGISTRY", registry),
        ("targetRegistryRecord", "TARGET_REGISTRY", registry),
        (
            "pendingSourceRegistryReveal",
            "PENDING_SOURCE",
            pending_reveal,
        ),
        (
            "pendingTargetRegistryReveal",
            "PENDING_TARGET",
            pending_reveal,
        ),
    ];
    for (key, suffix, validate) in nested {
        if let Some(value) = get(fields, key) {
            validate(Some(value), &format!("{code}_{suffix}"))?;
        }
    }
    if let Some(CanonicalValue::Object(policy)) = get(fields, "timePolicy") {
        let expiry = get(fields, "expiresAt").map_or(Some("0"), number_text);
        if get(policy, "runtimeExpiresAtMs").and_then(number_text) != expiry {
            return Err(format!("{code}_TIME_EXPIRES"));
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
            "expired",
        ],
        &format!("{code}_STATUS"),
    )?;
    if matches!(get(fields, "status"), Some(CanonicalValue::String(status)) if status == "intent")
        && let Some(key) = PROGRESS.iter().find(|key| get(fields, key).is_some())
    {
        return Err(format!("{code}_INTENT_{key}"));
    }
    Ok(())
}
